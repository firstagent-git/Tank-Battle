// Weapon roster and firing rules. Pure module (no DOM).
// Aiming happens in the tank's local frame on the planet surface: 90 deg = straight
// "up" (radially away from the planet center), 0/180 deg = along the surface tangent.
// A weapon's `fire` returns a list of "launched" effects consumed by game.js:
//   { kind: 'projectile', p: {...} }  — ballistic entity
//   { kind: 'skip' }                   — end turn immediately
//   { kind: 'shield', tank }           — defensive buff until the owner's next turn

import { planetGeometry, isSolid, WORLD_W, WORLD_H } from './terrain.js';
import { BARREL_LENGTH, BARREL_MOUNT_OFFSET } from './physics.js';
import { WEAPON_CONFIG } from './config/weapons.config.js';

export const WEAPONS = WEAPON_CONFIG.map((w) => ({
  id: w.id,
  name: w.name,
  ammo: w.ammo,
  power: w.power,
  flightSpeed: w.flightSpeed,
  desc: w.desc,
  startsUnlocked: w.startsUnlocked,
  buildable: w.buildable,
  buildTurns: w.buildTurns,
  sprite: w.sprite,
}));

export function getWeapon(id) {
  return WEAPONS.find((w) => w.id === id) || WEAPONS[0];
}

const MAX_SPEED = 620; // px/s at power 100

// Outward radial unit vector ("local up") of a tank on the planet surface.
export function tankUp(tank, planet) {
  const dx = tank.x - planet.cx;
  const dy = tank.y - planet.cy;
  const d = Math.hypot(dx, dy) || 1;
  return { x: dx / d, y: dy / d };
}

// Unit launch direction for an aim angle in the tank's local frame:
// 0 = along the surface to the right, 90 = straight up (radially outward),
// 180 = along the surface to the left.
export function launchDirection(tank, angleDeg, planet) {
  const up = tankUp(tank, planet);
  const right = { x: -up.y, y: up.x }; // local tangent pointing "right"
  const a = (angleDeg * Math.PI) / 180;
  return {
    x: right.x * Math.cos(a) + up.x * Math.sin(a),
    y: right.y * Math.cos(a) + up.y * Math.sin(a),
  };
}

// Convert a world-space target point into a local aim angle (0..180 deg) for a tank.
export function aimAngleAt(tank, tx, ty, planet) {
  const up = tankUp(tank, planet);
  const right = { x: -up.y, y: up.x };
  const dx = tx - tank.x;
  const dy = ty - (tank.y - 10);
  const ang = Math.atan2(dx * up.x + dy * up.y, dx * right.x + dy * right.y);
  return Math.max(0, Math.min(180, (ang * 180) / Math.PI));
}

// Muzzle position: at the tip of the barrel, using the same mount offset and
// length as the renderer. On steep slopes the fixed offset can end up inside
// the ground, so when terrain data is provided the muzzle is walked outward
// along the barrel until it is in free space (a shell must never start buried
// in the hillside).
export function muzzlePosition(tank, angleDeg, planet = planetGeometry(WORLD_W, WORLD_H), heights = null, width = WORLD_W) {
  const up = tankUp(tank, planet);
  const dir = launchDirection(tank, angleDeg, planet);
  let mx = tank.x + up.x * BARREL_MOUNT_OFFSET + dir.x * BARREL_LENGTH;
  let my = tank.y + up.y * BARREL_MOUNT_OFFSET + dir.y * BARREL_LENGTH;
  if (heights) {
    for (let i = 0; i < 20 && isSolid(heights, width, mx, my); i++) {
      mx += dir.x * 2;
      my += dir.y * 2;
    }
  }
  return { x: mx, y: my };
}

// facing is derived from the aim angle (used for sprite mirroring)
export function facingForAngle(angleDeg) {
  return angleDeg <= 90 ? 1 : -1;
}

// Fire a weapon from a tank. angleDeg: 0 = right along the surface, 90 = straight
// up, 180 = left. Returns { effects, events }.
export function fireWeapon(weapon, tank, angleDeg, power, planet = planetGeometry(WORLD_W, WORLD_H), heights = null, width = WORLD_W) {
  const effects = [];
  const events = [{ type: 'shot', weapon: weapon.id, x: tank.x, y: tank.y - 12 }];
  const speed = (power / 100) * MAX_SPEED * weapon.power;
  const from = muzzlePosition(tank, angleDeg, planet, heights, width);

  const baseProjectile = (over = {}) => {
    const dir = launchDirection(tank, angleDeg, planet);
    return {
      kind: 'projectile',
      p: {
        x: from.x, y: from.y, vx: dir.x * speed, vy: dir.y * speed, age: 0,
        weapon: weapon.id, owner: tank.index, flightSpeed: weapon.flightSpeed, flightDistance: 0, parked: false,
        radius: over.radius ?? 32,
        maxDamage: over.maxDamage ?? 48,
        type: over.type ?? 'shell',
        bounces: over.bounces ?? 0,
        accel: over.accel ?? 0,
        drill: over.drill ?? 0,
        napalm: over.napalm ?? 0,
      },
    };
  };

  switch (weapon.id) {
    case 'shell':
      effects.push(baseProjectile());
      break;
    case 'grenade':
      effects.push(baseProjectile({ type: 'grenade', bounces: 3, radius: 26, maxDamage: 45 }));
      break;
    case 'shotgun': {
      for (let i = -1; i <= 1; i++) {
        const dir = launchDirection(tank, angleDeg + i * 3.44, planet);
        const sp = speed * (0.92 + 0.08 * (i + 1));
        effects.push({
          kind: 'projectile',
          p: {
            x: from.x, y: from.y,
            vx: dir.x * sp,
            vy: dir.y * sp,
            age: 0, weapon: 'shotgun', owner: tank.index, flightSpeed: null, flightDistance: 0, parked: false, radius: 12, maxDamage: 18, type: 'shell', bounces: 0,
          },
        });
      }
      break;
    }
    case 'missile':
      effects.push(baseProjectile({ type: 'missile', accel: 260, radius: 24, maxDamage: 48 }));
      break;
    case 'bunker':
      effects.push(baseProjectile({ type: 'bunker', drill: 46, radius: 30, maxDamage: 60 }));
      break;
    case 'napalm': {
      // Napalm is delivered by a small plane, not fired from the barrel.
      // The plane ascends radially to a safe cruise altitude, flies tangentially
      // at constant orbital radius (unaffected by wind/gravity), and releases the
      // napalm payload when it reaches its destination. Power defines distance.
      const direction = angleDeg <= 90 ? 1 : -1;
      const flightDist = (power / 100) * width;
      effects.push({
        kind: 'projectile',
        p: {
          x: tank.x, y: tank.y,
          vx: 0, vy: 0,
          age: 0,
          weapon: 'napalm',
          owner: tank.index,
          type: 'napalm_plane',
          phase: 'ascend',
          direction,
          targetDist: flightDist,
          flownDist: 0,
          flightSpeed: null,
          flightDistance: 0,
          parked: false,
          radius: 0,
          maxDamage: 0,
        },
      });
      break;
    }
    case 'shield':
      effects.push({ kind: 'shield', tank });
      break;
    case 'skip':
      effects.push({ kind: 'skip' });
      break;
    default:
      effects.push(baseProjectile());
  }
  return { effects, events };
}
