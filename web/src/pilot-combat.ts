import type { CharacterStatus } from './api.ts';

export function comparePilotCombatStats(a: CharacterStatus, b: CharacterStatus, key: 'kills' | 'deaths', ascending: boolean): number {
  const left = a[key];
  const right = b[key];
  if (left == null) return right == null ? 0 : 1;
  if (right == null) return -1;
  return ascending ? left - right : right - left;
}
