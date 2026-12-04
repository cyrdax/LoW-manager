interface FleetAuthority {
  fleet_boss_id?: number;
  role: string;
}

// Fleet boss is an ownership flag, independent of the pilot's command position.
// Prefer ESI's explicit owner; keep legacy FC behavior only when it is absent.
export function hasFleetCommand(fleet: FleetAuthority | null | undefined, characterId: number): boolean {
  if (!fleet) return false;
  return fleet.fleet_boss_id != null
    ? fleet.fleet_boss_id === characterId
    : fleet.role === 'fleet_commander';
}
