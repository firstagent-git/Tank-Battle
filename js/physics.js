// Pure physics & damage model for a planet world. No DOM — unit-testable in Node.
// Gravity always points toward the center of the planet sphere, so projectiles
// follow curved ballistic arcs around the planet, not straight-down parabolas.
import { surfaceY, isSolid, carveCircle, clampX, planetGeometry, columnAngle } from './terrain.js';
import { hitTestExplosion, destroyUpgrade } from './upgrades.js';

export const GRAVITY = 340; // px/s^2 at the surface, directed at the planet center
export const TANK_SCALE = 1.3; // tank collision & display size relative to the classic 26x18 tank
export const TANK_HALF_W = 13 * TANK_SCALE;
export const TANK_HALF_H = 9 * TANK_SCALE;
export const BARREL_LENGTH = 15;
export const BARREL_MOUNT_OFFSET = TANK_HALF_H * 2 - 1;

// Projectiles that get farther than R * ESCAPE_FACTOR from the planet center (or
// far above the world) are lost in space and count as out of bounds. With
// constant-magnitude radial gravity there is no true escape velocity, so the
// outward-moving rule only fires far beyond any reachable lob (max climb ~v^2/2g);
// out-of-bounds and MAX_AGE are the effective "lost in space" conditions, and
// MAX_AGE caps any (near-)orbital loops so a turn can never stall.
const ESCAPE_FACTOR = 3;
const ESCAPE_ORBIT = 2.5;
const MAX_AGE = 10; // seconds of flight before the shell fizzles out

// Step a projectile by dt. Gravity accelerates it toward the planet center.
// Returns {hit, x, y} — hit=true when it touched solid terrain or left the world.
// Mutates p.x/p.y/p.vx/p.vy.
export function stepProjectile(p, heights, width, height, wind, dt, distanceLimit = Infinity) {
  const g = planetGeometry(width, height);
  p.vx += wind * dt * 6 * (p.windFactor ?? 1); // wind acceleration, scaled down (screen-horizontal)
  if (p.accel) {
    const len = Math.hypot(p.vx, p.vy) || 1;
    p.vx += (p.vx / len) * p.accel * dt;
    p.vy += (p.vy / len) * p.accel * dt;
  }
  // sub-step to avoid tunneling through thin terrain
  const steps = Math.max(1, Math.ceil((Math.hypot(p.vx, p.vy) * dt) / 4));
  const sdt = dt / steps;
  let travelled = 0;
  for (let i = 0; i < steps; i++) {
    // radial gravity: toward the sphere center, magnitude ~GRAVITY at the surface
    const dx = g.cx - p.x;
    const dy = g.cy - p.y;
    const dist = Math.hypot(dx, dy) || 1;
    p.vx += (GRAVITY * dx / dist) * sdt;
    p.vy += (GRAVITY * dy / dist) * sdt;
    const mx = p.vx * sdt;
    const my = p.vy * sdt;
    const move = Math.hypot(mx, my);
    const remaining = distanceLimit - travelled;
    if (move > remaining && remaining >= 0) {
      const fraction = move ? remaining / move : 0;
      p.x += mx * fraction;
      p.y += my * fraction;
      p.age += sdt * fraction;
      travelled += remaining;
      return { hit: false, budget: true, distance: travelled, x: p.x, y: p.y };
    }
    p.x += mx;
    p.y += my;
    p.age += sdt;
    travelled += move;
    // escaping into space: moving outward and already far above the surface
    const radialV = (p.vx * -dx + p.vy * -dy) / dist; // outward component
    if (p.x < 0 || p.x >= width || p.y >= height + 60 || p.y < -2 * height || dist > g.R * ESCAPE_FACTOR || (radialV > 0 && dist > g.R * ESCAPE_ORBIT) || p.age > MAX_AGE) {
      return { hit: true, x: p.x, y: p.y, out: true, distance: travelled };
    }
    if (isSolid(heights, width, p.x, p.y)) {
      return { hit: true, x: p.x, y: p.y, out: false, distance: travelled };
    }
  }
  return { hit: false, x: p.x, y: p.y, distance: travelled };
}

// Bounce a projectile off the planet surface (for grenades): reflect the velocity
// about the radial surface normal. Returns true if still alive.
export function bounceProjectile(p, heights, width, height = 540, restitution = 0.45) {
  const g = planetGeometry(width, height);
  const sx = clampX(p.x, width);
  const sy = heights[sx];
  if (p.y < sy) return true; // still above the surface
  // push the projectile back out along the radial direction
  const nx = p.x - g.cx;
  const ny = p.y - g.cy;
  const nd = Math.hypot(nx, ny) || 1;
  const ux = nx / nd;
  const uy = ny / nd;
  const surfD = Math.hypot(sx - g.cx, sy - g.cy);
  if (nd < surfD) {
    p.x = g.cx + ux * (surfD + 1);
    p.y = g.cy + uy * (surfD + 1);
  }
  // reflect the inward velocity component about the surface normal
  const vn = p.vx * ux + p.vy * uy;
  if (vn < 0) {
    p.vx -= (1 + restitution) * vn * ux;
    p.vy -= (1 + restitution) * vn * uy;
  }
  p.vx *= 0.7;
  p.vy *= 0.7;
  if (Math.abs(vn) < 30) {
    p.vx += ux * 60; // keep it lively
    p.vy += uy * 60;
  }
  return Math.hypot(p.vx, p.vy) > 12;
}

// Explosion: carve a crater (bigger than the damage radius, scaled by weapon size)
// and damage tanks with linear falloff. Returns list of damage events.
export function explode(state, cx, cy, radius, maxDamage, { carve = true, weapon } = {}) {
  const events = [];
  if (carve) carveCircle(state.heights, state.width, cx, cy, radius * 1.35, state.height);
  for (const t of state.tanks) {
    if (!t.alive) continue;
    const d = Math.hypot(t.x - cx, t.y - TANK_HALF_H - cy);
    if (d <= radius) {
      let dmg = Math.round(maxDamage * (1 - d / radius) + maxDamage * 0.25);
      if (t.shield) {
        dmg = 0; // a shield absorbs the hit completely
        t.shield = false; // one hit breaks the shield
        t.shieldTurns = 0;
      }
      t.hp -= dmg;
      events.push({ type: 'damage', tank: t, amount: dmg, x: t.x, y: t.y - TANK_HALF_H });
      if (t.hp <= 0) {
        t.alive = false;
        events.push({ type: 'kill', tank: t, x: t.x, y: t.y - TANK_HALF_H });
      }
    }
  }
  // Destroy any upgrades caught in the explosion blast
  if (state.upgrades && state.upgrades.length > 0) {
    const hitUpgrades = hitTestExplosion(state, cx, cy, radius);
    for (const u of hitUpgrades) {
      const ev = destroyUpgrade(state, u.id);
      if (ev) {
        events.push({ type: 'upgrade_destroyed', x: ev.x, y: ev.y, weaponId: ev.weaponId, owner: ev.owner, wasComplete: ev.wasComplete });
        if (ev.weaponLost) {
          events.push({ type: 'weapon_lost', weaponId: ev.weaponId, owner: ev.owner });
          const ownerTank = state.tanks?.[ev.owner];
          if (ownerTank) {
            ownerTank.ammo[ev.weaponId] = 0;
            if (ownerTank.unlocked) ownerTank.unlocked = ownerTank.unlocked.filter((id) => id !== ev.weaponId);
          }
        }
      }
    }
  }
  events.push({ type: 'explosion', x: cx, y: cy, radius, weapon });
  if (state.events) state.events.push(...events); // notify renderer/audio even on ground-only hits
  return events;
}

// Resting base height for a tank at column x. The hull bottom is tilted by the
// radial angle at the tank, so the base rests where that hull line first touches
// the terrain: min over footprint columns of heights[c] - (c - x) * tan(tilt).
// This keeps the tilted hull tangent to the surface on slopes instead of digging
// one corner into the ground.
function restYAt(state, x) {
  const g = state.planet || planetGeometry(state.width, state.height);
  const tan = Math.tan(columnAngle(x, g)); // y-independent: matches the hull tilt, stable across ticks
  const x0 = clampX(x - TANK_HALF_W, state.width);
  const x1 = clampX(x + TANK_HALF_W, state.width);
  let restY = Infinity;
  for (let c = x0; c <= x1; c++) restY = Math.min(restY, state.heights[c] - (c - x) * tan);
  return restY;
}

// Let tanks fall/settle onto the (possibly carved) surface. Falling follows the
// planet's gravity: an unsupported tank moves along its own radial line TOWARD
// THE SPHERE CENTER (not straight down) until its hull touches the ground, at
// most `maxFall` px per call. The tank rests where its radially tilted hull line
// first touches the terrain, and a pad is shaped along that hull line so it sits
// flush on slopes — no corner buried in the ground, no corner floating. If the
// ground under a tank is dug away completely, it falls out of the world and
// checkFallout eliminates it.
// Returns true if any tank moved (or terrain was adjusted).
export function settleTanks(state, maxFall = 400) {
  const g = planetGeometry(state.width, state.height);
  let moved = false;
  for (const t of state.tanks) {
    if (!t.alive) continue;
    let restY = restYAt(state, t.x);
    let landed = true;
    if (t.y < restY - 0.5) {
      // radial fall toward the planet center
      const dx = t.x - g.cx;
      const dy = t.y - g.cy;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const sx = t.x;
      const sy = t.y;
      landed = false;
      let s = 0;
      while (s < maxFall) {
        s = Math.min(maxFall, s + 1);
        const nx = sx - ux * s;
        const ny = sy - uy * s;
        t.x = nx;
        t.y = ny;
        if (nx < 0 || nx >= state.width || ny > state.height + 40) break; // fell out
        const ry = restYAt(state, nx);
        if (ny >= ry - 0.5) {
          t.y = ry; // touch down on the surface
          restY = ry;
          landed = true;
          break;
        }
      }
      moved = true;
    } else if (t.y > restY + 0.5) {
      t.y = restY; // snap up when genuinely buried (0.5px tolerance avoids float jitter)
      moved = true;
    }
    if (!landed) continue; // still in the air (or falling out of the world)
    // shape a pad under the tank along the tilted hull line (same tilt the
    // renderer uses), so the tank sits flush with the ground on slopes
    const tanTilt = Math.tan(columnAngle(t.x, g));
    const x0 = clampX(t.x - TANK_HALF_W, state.width);
    const x1 = clampX(t.x + TANK_HALF_W, state.width);
    for (let x = x0; x <= x1; x++) {
      const padY = t.y + (x - t.x) * tanTilt;
      if (state.heights[x] !== padY) {
        state.heights[x] = padY;
        state.terrainChanged = true;
        moved = true;
      }
    }
    // keep resting tanks inside the world horizontally
    t.x = Math.max(TANK_HALF_W, Math.min(state.width - TANK_HALF_W, t.x));
  }
  return moved;
}

// A tank is destroyed if it fell out of the world (e.g. all ground under it was
// dug away). Marked with fellOut so resolveKills can eliminate the player instead
// of respawning them.
export function checkFallout(state) {
  const events = [];
  for (const t of state.tanks) {
    if (t.alive && (t.y > state.height + 40 || t.x < 0 || t.x >= state.width)) {
      t.alive = false;
      t.hp = 0;
      t.fellOut = true;
      events.push({ type: 'kill', tank: t, x: clampX(t.x, state.width), y: Math.min(t.y, state.height - 10), fell: true });
    }
  }
  return events;
}

// Distance-based damage helper for tests/UI.
export function damageAt(d, radius, maxDamage) {
  if (d > radius) return 0;
  return Math.round(maxDamage * (1 - d / radius) + maxDamage * 0.25);
}

// --- Napalm delivery plane ---
// The plane ascends radially from the tank to a safe cruise altitude, then
// flies tangentially at constant orbital radius (same altitude relative to
// the planet center). It is unaffected by wind and gravity. When it has
// flown its target distance (set by shot power), it releases the napalm.

export const PLANE_SPEED = 260; // px/s tangential cruise speed
export const PLANE_ASCEND_SPEED = 200; // px/s radial ascend speed
export const PLANE_CRUISE_ALT = 200; // px above the base sphere surface (clears all mountains)

// Step a napalm plane by dt. Returns { arrived, x, y } — arrived=true when the
// plane has flown its target distance and should release its payload.
// Mutates p.x/p.y/p.vx/p.vy/p.phase/p.flownDist.
export function stepPlane(p, width, height, dt) {
  const g = planetGeometry(width, height);
  const cruiseR = g.R + PLANE_CRUISE_ALT;
  const dx = p.x - g.cx;
  const dy = p.y - g.cy;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist; // radial outward unit vector
  const uy = dy / dist;

  if (p.phase === 'ascend') {
    const remaining = cruiseR - dist;
    const step = PLANE_ASCEND_SPEED * dt;
    if (remaining <= step) {
      // Reached cruise altitude: snap to cruise radius, switch to tangential flight
      p.x = g.cx + ux * cruiseR;
      p.y = g.cy + uy * cruiseR;
      p.phase = 'cruise';
      p.vx = -uy * p.direction * PLANE_SPEED;
      p.vy = ux * p.direction * PLANE_SPEED;
    } else {
      p.x += ux * step;
      p.y += uy * step;
    }
    p.age += dt;
    return { arrived: false, x: p.x, y: p.y };
  }

  // Cruise phase: fly tangentially at constant orbital radius.
  const move = PLANE_SPEED * dt;
  const remaining = p.targetDist - p.flownDist;
  if (remaining <= move) {
    // Destination reached: advance the final fraction and report arrival.
    const frac = move > 0 ? remaining / move : 0;
    p.x += p.vx * dt * frac;
    p.y += p.vy * dt * frac;
    const ndx = p.x - g.cx;
    const ndy = p.y - g.cy;
    const nd = Math.hypot(ndx, ndy) || 1;
    p.x = g.cx + (ndx / nd) * cruiseR;
    p.y = g.cy + (ndy / nd) * cruiseR;
    p.flownDist = p.targetDist;
    p.age += dt * frac;
    return { arrived: true, x: p.x, y: p.y };
  }

  // Normal cruise step: move along the tangent, then project back onto the
  // cruise sphere so altitude relative to the planet center stays constant.
  p.x += p.vx * dt;
  p.y += p.vy * dt;
  const ndx = p.x - g.cx;
  const ndy = p.y - g.cy;
  const nd = Math.hypot(ndx, ndy) || 1;
  p.x = g.cx + (ndx / nd) * cruiseR;
  p.y = g.cy + (ndy / nd) * cruiseR;
  const nux = ndx / nd;
  const nuy = ndy / nd;
  p.vx = -nuy * p.direction * PLANE_SPEED;
  p.vy = nux * p.direction * PLANE_SPEED;
  p.flownDist += move;
  p.age += dt;
  return { arrived: false, x: p.x, y: p.y };
}

