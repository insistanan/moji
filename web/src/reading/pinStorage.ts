export function pinKey(session: string) {
  return `talk:board:${session}`;
}

export function readPins(key: string): string[] {
  const raw = localStorage.getItem(key);
  if (raw === null) return [];
  const pins: unknown = JSON.parse(raw);
  if (!Array.isArray(pins) || !pins.every((pin) => typeof pin === 'string')) {
    throw new Error('对照板记录格式异常。');
  }
  return [...new Set<string>(pins)];
}

export function writePins(key: string, pins: string[]) {
  localStorage.setItem(key, JSON.stringify(pins));
}
