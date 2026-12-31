/**
 * "Something changed, ask again", from where it is heard (the workspace's event
 * stream, in the store) to what shows it, wherever that is on the page.
 */
export interface Signal {
  send: () => void;
  /** Calls `listener` at every send; returns the unsubscribe. */
  on: (listener: () => void) => () => void;
}

export function createSignal(): Signal {
  const listeners = new Set<() => void>();
  return {
    send: () => {
      for (const listener of [...listeners]) listener();
    },
    on: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** Announcements may have changed, for the banner. */
export const announcementsChanged = createSignal();

/** The user's notifications may have changed, for the bell. */
export const notificationsChanged = createSignal();
