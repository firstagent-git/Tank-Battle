// Core game state machine. Pure module (no DOM) — unit-testable in Node.
import { WORLD_W, WORLD_H, generateTerrain, planetGeometry, placeSpawns, makeRng, surfaceY } from './terrain.js';
import { stepProjectile, stepPlane, bounceProjectile, explode, settleTanks, checkFallout, TANK_HALF_W, TANK_HALF_H } from './physics.js';
import { WEAPONS, getWeapon, fireWeapon, muzzlePosition, facingForAngle } from './weapons.js';
import { createUpgrade, tickOwnerUpgrades, destroyUpgrade, removePlayerUpgrades, countCompleteUpgrades, isValidPlacement, upgradeSizePx, hitTestFire, hitTestExplosion, hitTestUpgrade } from './upgrades.js';

export const TANK_HP = 100;

export const PLAYER_COLORS = ['#ff5252', '#4fc3f7', '#9ccc65', '#ffb142'];

export function createGame({ playerConfigs, seed = 1, width = WORLD_W, height = WORLD_H }) {
  const rng = makeRng(seed ^ 0xabcdef);
  const planet = planetGeometry(width, height);
  const heights = generateTerrain(seed, width, height);
  const players = playerConfigs.map((cfg, i) => ({
    index: i,
    name: cfg.name || `Player ${i + 1}`,
    color: cfg.color || PLAYER_COLORS[i % PLAYER_COLORS.length],
    isCPU: !!cfg.isCPU,
    alive: true,
    elims: 0,
  }));
  // Tanks are placed at least width/numPlayers apart: half a screen for 2 players,
  // a third for 3, a quarter for 4.
  const minSpawnDist = width / players.length;
  const spots = placeSpawns(heights, width, height, rng, players.length, minSpawnDist);
  const tanks = players.map((p, i) => {
    const spot = spots[i];
    // Only weapons that start unlocked have ammo; others start at 0.
    const ammo = {};
    const unlocked = [];
    for (const w of WEAPONS) {
      if (w.startsUnlocked) {
        ammo[w.id] = w.ammo;
        unlocked.push(w.id);
      } else {
        ammo[w.id] = 0;
      }
    }
    return {
      index: p.index, player: p, x: spot.x, y: spot.y, hp: TANK_HP,
      alive: true, facing: rng() < 0.5 ? -1 : 1, shield: false, shieldTurns: 0,
      barrelAngle: 45,
      weapon: 'shell', ammo, unlocked, counted: false,
    };
  });
  const state = {
    seed, width, height, heights, rng, planet,
    players, tanks,
    phase: 'aim', // 'aim' | 'resolving' | 'gameover'
    current: 0, turn: 1, round: 1,
    wind: 0,
    projectiles: [], fires: [], upgrades: [],
    events: [],
    aim: { angle: 45, power: 60 },
    winner: null, draw: false,
    lastShot: null,
    terrainChanged: false,
    weapons: WEAPONS,
  };
  newWind(state);
  return state;
}

export function newWind(state) {
  state.wind = Math.round((state.rng() * 2 - 1) * 5);
  state.events.push({ type: 'wind', wind: state.wind });
}

export function currentTank(state) {
  const t = state.tanks[state.current];
  return t && t.alive ? t : null;
}

function nextAliveIndex(state, from) {
  const n = state.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (from + i) % n;
    if (state.players[idx].alive && state.tanks[idx].alive) return idx;
  }
  return -1;
}

// Advance to the next player's turn.
export function advanceTurn(state) {
  const idx = nextAliveIndex(state, state.current);
  if (idx === -1) {
    endGame(state);
    return;
  }
  if (idx <= state.current) state.round++;
  state.current = idx;
  state.turn++;
  // Projectiles whose owners have been eliminated keep flying, one budget per turn.
  for (const p of state.projectiles) {
    if (!state.players[p.owner]?.alive) { p.parked = false; p.flightDistance = 0; }
  }
  const t = state.tanks[idx];
  // Shield lasts 3 of the owner's turns or until it takes a hit.
  if (t.shield) {
    t.shieldTurns--;
    if (t.shieldTurns <= 0) t.shield = false;
  }
  state.phase = 'aim';
  // Remember this tank's barrel position from its previous turn.
  state.aim = { angle: t.barrelAngle ?? 45, power: 60 };
  // Tick build countdown for the new current player's upgrades
  const upgradeEvents = tickOwnerUpgrades(state, idx);
  for (const ue of upgradeEvents) {
    if (ue.type === 'upgrade_complete') {
      const w = getWeapon(ue.weaponId);
      const tank = state.tanks[ue.owner];
      if (tank && w) {
        // Add full config ammo on top of remaining ammo
        if (tank.ammo[ue.weaponId] !== Infinity) {
          tank.ammo[ue.weaponId] += w.ammo;
        }
        if (!tank.unlocked.includes(ue.weaponId)) {
          tank.unlocked.push(ue.weaponId);
        }
        state.events.push({ type: 'upgrade_complete', weaponId: ue.weaponId, owner: ue.owner, x: ue.upgrade.x, y: ue.upgrade.y });
      }
    }
  }
  newWind(state);
}

export function selectWeapon(state, weaponId) {
  const t = currentTank(state);
  if (!t || state.phase !== 'aim') return false;
  const w = getWeapon(weaponId);
  if (!w) return false;
  // Only allow selecting unlocked weapons with ammo
  if (!t.unlocked.includes(weaponId)) return false;
  if (t.ammo[weaponId] <= 0) return false;
  t.weapon = weaponId;
  return true;
}

// Get the list of buildable weapons for the current tank.
export function getBuildableWeapons(state) {
  const t = currentTank(state);
  if (!t) return [];
  return WEAPONS.filter((w) => w.buildable);
}

// Check if the current player can start a build this turn.
export function canBuild(state) {
  const t = currentTank(state);
  if (!t || state.phase !== 'aim') return false;
  // One build per turn: check if a build was already started this turn
  if (state.buildUsedThisTurn) return false;
  return true;
}

// Start building an upgrade at position x. Uses the whole turn.
export function build(state, weaponId, x) {
  const t = currentTank(state);
  if (!t || state.phase !== 'aim') return false;
  if (state.buildUsedThisTurn) return false;
  const w = getWeapon(weaponId);
  if (!w || !w.buildable) return false;
  const size = upgradeSizePx();
  if (!isValidPlacement(state, t, x, size)) return false;
  
  state.buildUsedThisTurn = true;
  const upgrade = createUpgrade(state, t.index, weaponId, x);
  state.events.push({ type: 'build_start', weaponId, owner: t.index, x: upgrade.x, y: upgrade.y, remainingTurns: upgrade.remainingTurns });
  
  // Building uses the whole turn
  resumeOwnedProjectiles(state, t.index);
  if (hasActiveProjectiles(state)) state.phase = 'resolving';
  else endTurn(state);
  return true;
}

function hasActiveProjectiles(state) { return state.projectiles.some((p) => !p.parked); }

function resumeOwnedProjectiles(state, owner) {
  for (const p of state.projectiles) {
    if (p.owner === owner && p.parked) { p.parked = false; p.flightDistance = 0; }
  }
}

// Fire the currently selected weapon. Returns true if the shot was taken.
export function fire(state, { angle, power } = {}) {
  const t = currentTank(state);
  if (!t || state.phase !== 'aim') return false;
  const weapon = getWeapon(t.weapon);
  if (!t.unlocked.includes(weapon.id)) return false;
  if (t.ammo[weapon.id] <= 0) return false;
  resumeOwnedProjectiles(state, t.index);
  if (angle !== undefined) state.aim.angle = angle;
  if (power !== undefined) state.aim.power = power;
  state.aim.angle = Math.max(0, Math.min(180, state.aim.angle));
  t.facing = facingForAngle(state.aim.angle);
  t.barrelAngle = state.aim.angle;
  if (t.ammo[weapon.id] !== Infinity) t.ammo[weapon.id]--;

  const { effects, events } = fireWeapon(weapon, t, state.aim.angle, state.aim.power, state.planet, state.heights, state.width);
  state.events.push(...events);
  state.lastShot = { weapon: weapon.id, angle: state.aim.angle, power: state.aim.power, tank: t.index };

  for (const e of effects) {
    if (e.kind === 'projectile') {
      state.projectiles.push(e.p);
    } else if (e.kind === 'shield') {
      t.shield = true;
      t.shieldTurns = 3;
      state.events.push({ type: 'shield', tank: t.index, x: t.x, y: t.y - 20 });
    } else if (e.kind === 'skip') {
      state.events.push({ type: 'skip', tank: t.index });
    }
  }
  if (hasActiveProjectiles(state)) state.phase = 'resolving';
  else endTurn(state);
  return true;
}

function impactProjectile(state, p) {
  switch (p.type) {
    case 'grenade':
      if (p.bounces > 0) {
        p.bounces--;
        if (bounceProjectile(p, state.heights, state.width, state.height)) {
          state.events.push({ type: 'bounce', x: p.x, y: p.y });
          return true; // still flying after a bounce
        }
      }
      explode(state, p.x, p.y, p.radius, p.maxDamage, { weapon: p.type });
      break;
    case 'bunker':
      if (p.drill > 0) {
        p.drill = 0;
        p.y += 46; // drill into the ground before detonating
      }
      explode(state, p.x, p.y, p.radius, p.maxDamage, { weapon: p.type });
      break;
    case 'napalm': {
      explode(state, p.x, p.y, p.radius, p.maxDamage, { weapon: p.type });
      // Burn area covers roughly 3x the tank width, centered on the impact point.
      const burnWidth = TANK_HALF_W * 2 * 3;
      const n = p.napalm || 7;
      for (let i = 0; i < n; i++) {
        const spread = n > 1 ? (i / (n - 1) - 0.5) * burnWidth : 0;
        const fx = p.x + spread + (state.rng() * 2 - 1) * 6;
        const fy = surfaceY(state.heights, fx, state.width);
        state.fires.push({ x: fx, y: fy, until: state.turn + 3, dps: 9, owner: p.owner, born: state.turn });
      }
      state.events.push({ type: 'napalm', x: p.x, y: p.y });
      break;
    }
    default: // shell, pellet, missile
      explode(state, p.x, p.y, p.radius, p.maxDamage, { weapon: p.type });
  }
  return false;
}

// Direct hull collision: closest approach of the segment travelled this frame
// to each tank's hull circle. Checking the whole segment (not just the end
// point) means a fast missile can never tunnel through a tank between frames.
// The owner is ignored while the projectile is young: the muzzle starts within
// a hull radius of its own tank, so the first frames would clip it otherwise.
function segmentHitsTank(state, x0, y0, x1, y1, owner, age) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lenSq = dx * dx + dy * dy;
  for (const t of state.tanks) {
    if (!t.alive) continue;
    if (t.index === owner && age < 0.25) continue;
    const cx = t.x;
    const cy = t.y - TANK_HALF_H;
    // A shielded tank is protected by the whole shield bubble (radius 36, same
    // as the renderer draws it): enemy projectiles are stopped and destroyed
    // at the bubble edge instead of flying through to the hull.
    const hitR = t.shield ? 36 : TANK_HALF_W;
    let u = lenSq > 0 ? ((cx - x0) * dx + (cy - y0) * dy) / lenSq : 0;
    u = Math.max(0, Math.min(1, u));
    const px = x0 + dx * u;
    const py = y0 + dy * u;
    if (Math.hypot(px - cx, py - cy) <= hitR) return t;
  }
  return null;
}

function updateProjectiles(state, dt) {
  const survivors = [];
  const spawned = [];
  for (const p of state.projectiles) {
    if (p.parked) { survivors.push(p); continue; }

    if (p.type === 'napalm_plane') {
      // Plane flight: ascend radially, then cruise at constant orbital altitude.
      // Unaffected by wind, gravity, terrain, and tanks.
      const res = stepPlane(p, state.width, state.height, dt);
      if (res.arrived) {
        // Destination reached: release the napalm payload. The payload inherits
        // a fraction of the plane's velocity and is highly affected by wind.
        state.events.push({ type: 'napalm_release', x: p.x, y: p.y });
        spawned.push({
          x: p.x, y: p.y,
          vx: p.vx * 0.2, vy: p.vy * 0.2,
          age: 0,
          weapon: 'napalm',
          owner: p.owner,
          type: 'napalm',
          flightSpeed: null,
          flightDistance: 0,
          parked: false,
          radius: 18,
          maxDamage: 12,
          napalm: 7,
          windFactor: 4,
        });
      } else {
        survivors.push(p);
      }
      continue;
    }

    const remaining = p.flightSpeed == null ? Infinity : Math.max(0, p.flightSpeed * state.width - p.flightDistance);
    const ox = p.x;
    const oy = p.y;
    const res = stepProjectile(p, state.heights, state.width, state.height, state.wind, dt, remaining);
    p.flightDistance += res.distance || 0;
    if (!res.hit && segmentHitsTank(state, ox, oy, p.x, p.y, p.owner, p.age)) {
      res.hit = true;
      res.out = false;
    }
    if (!res.hit) {
      if (res.budget) p.parked = true;
      survivors.push(p);
    } else if (res.out) {
      state.events.push({ type: 'fizzle', x: Math.max(0, Math.min(state.width - 1, p.x)), y: Math.min(state.height - 1, p.y) });
    } else {
      if (impactProjectile(state, p)) survivors.push(p);
    }
  }
  state.projectiles = [...survivors, ...spawned];
}

function updateFires(state) {
  const survivors = [];
  for (const f of state.fires) {
    if (state.turn > f.until) continue;
    for (const t of state.tanks) {
      if (!t.alive) continue;
      if (Math.hypot(t.x - f.x, t.y - TANK_HALF_H - f.y) < 16) {
        let dmg = Math.round(f.dps);
        if (t.shield) {
          dmg = 0; // a shield absorbs the hit completely
          t.shield = false; // one hit breaks the shield
          t.shieldTurns = 0;
        }
        t.hp -= dmg;
        if (t.hp <= 0 && t.alive) {
          t.alive = false;
          state.events.push({ type: 'kill', tank: t, x: t.x, y: t.y - TANK_HALF_H, burn: true });
        }
      }
    }
    // Napalm fires also damage upgrades they touch
    if (state.upgrades && state.upgrades.length > 0) {
      const hitUpgrades = hitTestFire(state, f.x, f.y, 16);
      for (const u of hitUpgrades) {
        const ev = destroyUpgrade(state, u.id);
        if (ev) {
          state.events.push({ type: 'upgrade_destroyed', ...ev });
          if (ev.weaponLost) {
            const tank = state.tanks[ev.owner];
            if (tank) {
              tank.ammo[ev.weaponId] = 0;
              tank.unlocked = tank.unlocked.filter((id) => id !== ev.weaponId);
            }
            state.events.push({ type: 'weapon_lost', weaponId: ev.weaponId, owner: ev.owner });
          }
        }
      }
    }
    survivors.push(f);
  }
  state.fires = survivors;
}

// Process destroyed tanks: any destruction (bullet hit, burn, or fallout)
// eliminates the player outright — the last tank force standing wins, no respawn.
function resolveKills(state) {
  for (const t of state.tanks) {
    if (!t.alive && !t.counted) {
      t.counted = true;
      const p = t.player;
      p.alive = false;
      // Remove all upgrades owned by this player
      const removed = removePlayerUpgrades(state, t.index);
      for (const u of removed) {
        state.events.push({ type: 'upgrade_destroyed', x: u.x, y: u.y, weaponId: u.weaponId, owner: u.owner, wasComplete: u.complete });
      }
      state.events.push({ type: 'eliminated', player: p.index, tank: t.index, x: t.x, y: t.y - 20, fell: !!t.fellOut });
    }
  }
}

export function checkWin(state) {
  const alivePlayers = state.players.filter((p) => p.alive);
  if (alivePlayers.length === 1) {
    state.winner = alivePlayers[0].index;
    state.phase = 'gameover';
    state.events.push({ type: 'gameover', winner: state.winner });
    return true;
  }
  if (alivePlayers.length === 0) {
    state.draw = true;
    state.phase = 'gameover';
    state.events.push({ type: 'gameover', winner: null, draw: true });
    return true;
  }
  return false;
}

function endGame(state) {
  checkWin(state);
}

function endTurn(state) {
  resolveKills(state);
  if (checkWin(state)) return;
  state.buildUsedThisTurn = false;
  advanceTurn(state);
}

// Main per-frame update. dt in seconds. Fires, settling and fallout tick in
// every phase; projectiles only advance while resolving.
export function update(state, dt) {
  if (state.phase === 'gameover') return;
  updateFires(state);
  // Eliminated players' parked projectiles get their automatic allowance at the
  // start of subsequent turns, including while the live player is aiming.
  if (state.phase === 'resolving' || hasActiveProjectiles(state)) updateProjectiles(state, dt);
  settleTanks(state, 500);
  state.events.push(...checkFallout(state));
  if (state.phase === 'aim') {
    // resolve any pending deaths (burn/fallout or direct kills), then make
    // sure the current player can actually act
    resolveKills(state);
    if (checkWin(state)) return;
    if (!currentTank(state)) advanceTurn(state);
    return;
  }
  if (state.phase === 'resolving' && !hasActiveProjectiles(state)) {
    // Apply a final settle before passing control. Terrain pads can overlap
    // after close-range impacts, in which case settleTanks may keep reporting
    // terrain edits without any tank movement; that must not soft-lock a turn.
    settleTanks(state, 500);
    endTurn(state);
  }
}

// Flip the barrel to the mirrored direction (Tab): 45° <-> 135°, i.e. the other
// side. With the 0..180° aim angle the tank turns around automatically past 90°.
export function flipFacing(state) {
  const t = currentTank(state);
  if (!t || state.phase !== 'aim') return false;
  state.aim.angle = Math.max(0, Math.min(180, 180 - state.aim.angle));
  t.facing = facingForAngle(state.aim.angle);
  t.barrelAngle = state.aim.angle;
  return true;
}

// Charge-shot power curve: hold Space to charge, power ping-pongs 5..100..5.
// The shot is released (fired) when Space is let go, at the current power.
export function chargePower(elapsedMs, cycleMs = 2200) {
  const phase = (elapsedMs % (cycleMs * 2)) / cycleMs; // 0..2
  const t = phase <= 1 ? phase : 2 - phase; // ping-pong 0..1..0
  return Math.round(5 + t * 95);
}

// Force-end the current turn without consuming ammo (used by the turn timer).
export function forceSkip(state) {
  if (state.phase !== 'aim') return;
  const t = currentTank(state);
  if (t) t.barrelAngle = state.aim.angle;
  state.events.push({ type: 'skip', tank: state.current });
  resumeOwnedProjectiles(state, state.current);
  if (hasActiveProjectiles(state)) state.phase = 'resolving';
  else endTurn(state);
}

// Drain queued events (used by renderer/audio).
export function drainEvents(state) {
  const e = state.events;
  state.events = [];
  return e;
}

