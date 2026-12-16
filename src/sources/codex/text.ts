export const MAX_TEXT = 16_000;

export function clip(value: string, limit = MAX_TEXT): string {
  return value.length > limit ? value.slice(0, limit) + " [truncated]" : value;
}
