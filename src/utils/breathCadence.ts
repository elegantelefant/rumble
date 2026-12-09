// ABOUTME: Computes the wabi-sabi breath animation duration from local time of day.
// ABOUTME: Uses 4000ms during daytime hours and slows to 5000ms overnight (22:00-04:00).

export const DAY_BREATH_MS = 4000;
export const NIGHT_BREATH_MS = 5000;

export function isNightBreathWindow(now: Date = new Date()): boolean {
  const hour = now.getHours();
  return hour >= 22 || hour < 4;
}

export function breathCadenceMs(now: Date = new Date()): number {
  return isNightBreathWindow(now) ? NIGHT_BREATH_MS : DAY_BREATH_MS;
}

export function breathCadenceCss(now: Date = new Date()): string {
  return `${breathCadenceMs(now)}ms`;
}
