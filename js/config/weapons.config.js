// Weapon and upgrade settings. Edit the numbers here to rebalance the game.
export const WEAPON_CONFIG = [
  { id: 'shell', name: 'Shell', ammo: Infinity, power: 1.0, flightSpeed: 0.35,
    desc: 'Standard explosive shell (unlimited)',
    startsUnlocked: true, buildable: false },
  { id: 'grenade', name: 'Grenade', ammo: 5, power: 0.85, flightSpeed: 0.25,
    desc: 'Bounces before exploding',
    startsUnlocked: false, buildable: true, buildTurns: 2, sprite: 'upgrade_grenade.png' },
  { id: 'shotgun', name: 'Shotgun', ammo: 4, power: 0.9, flightSpeed: null,
    desc: 'Three close-range pellets',
    startsUnlocked: false, buildable: true, buildTurns: 3, sprite: 'upgrade_shotgun.png' },
  { id: 'missile', name: 'Missile', ammo: 3, power: 0.7, flightSpeed: 0.60,
    desc: 'Accelerates in flight',
    startsUnlocked: false, buildable: true, buildTurns: 3, sprite: 'upgrade_missile.png' },
  { id: 'bunker', name: 'Bunker Buster', ammo: 2, power: 0.8, flightSpeed: 0.25,
    desc: 'Drills into the ground, huge crater',
    startsUnlocked: false, buildable: true, buildTurns: 4, sprite: 'upgrade_bunker.png' },
  { id: 'napalm', name: 'Napalm', ammo: 2, power: 0.75, flightSpeed: null,
    desc: 'Plane bombing run; fire covers 3x tank width',
    startsUnlocked: false, buildable: true, buildTurns: 4, sprite: 'upgrade_napalm.png' },
  { id: 'shield', name: 'Shield', ammo: 3, power: 0, flightSpeed: null,
    desc: 'Blocks most damage until your next turn',
    startsUnlocked: false, buildable: true, buildTurns: 1, sprite: 'upgrade_shield.png' },
  { id: 'skip', name: 'Skip Turn', ammo: 5, power: 0, flightSpeed: null,
    desc: 'Pass', startsUnlocked: true, buildable: false },
];

// Global upgrade settings
export const UPGRADE_CONFIG = {
  placementRangeTanks: 3,   // placement range in tank widths
  spriteScaleOfTank: 0.72,  // upgrade size relative to the tank width (0.30 * 1.6 * 1.5)
  hitRadiusPx: null,        // null = derive from the sprite size
};

