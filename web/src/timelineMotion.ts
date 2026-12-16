export interface TimelineMotionState {
  seenRowKeys: Set<string>;
  seeded: boolean;
  olderRevision?: number;
}

const motionStates = new WeakMap<object, TimelineMotionState>();

export function timelineMotionStateFor(sessionCache: object): TimelineMotionState {
  let state = motionStates.get(sessionCache);
  if (!state) {
    state = { seenRowKeys: new Set(), seeded: false };
    motionStates.set(sessionCache, state);
  }
  return state;
}

export function unseenTimelineRowKeys(seenRowKeys: ReadonlySet<string>, rowKeys: readonly string[]): string[] {
  const unseen = new Set<string>();
  for (const key of rowKeys) if (!seenRowKeys.has(key)) unseen.add(key);
  return [...unseen];
}
