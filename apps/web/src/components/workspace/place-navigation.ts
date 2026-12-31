import type { PlaceId, ServerFile } from "./server-files";
import type { StorageMode } from "./save-scheduler";

interface Navigation {
  getMode: () => StorageMode;
  getPlace: () => PlaceId;
  list: (place: PlaceId) => Promise<ServerFile[] | "starting" | null>;
  apply: (place: PlaceId, files: ServerFile[]) => Promise<void>;
  /** Whether the current place's files, as they are here, have this one. */
  has: (path: string) => boolean;
  /** Brings the current place's files in line with the server's. */
  resync: (files: ServerFile[]) => Promise<void>;
}

/**
 * What came of a visit: the user is there, with the file; the place or the file
 * isn't there or isn't shared with them, and nothing moved; or they went
 * somewhere else before it was ready.
 */
export type Visit = "there" | "gone" | "superseded";

/**
 * Moves between places. Only the newest requested move may commit its fetched
 * file list, and a visit gives way to any request after it, also one to stay.
 */
export function createPlaceNavigator(options: Navigation) {
  let moves = 0;
  let requests = 0;

  const enter = async (place: PlaceId): Promise<boolean> => {
    if (options.getMode() !== "server") return false;
    requests++;
    if (place === options.getPlace()) return true;
    const move = ++moves;
    const files = await options.list(place);
    if (move !== moves || !Array.isArray(files)) return false;
    await options.apply(place, files);
    return true;
  };

  /** Goes to a place for a file in it, or with null for the place alone. */
  const visit = async (place: PlaceId, file: string | null): Promise<Visit> => {
    if (options.getMode() !== "server") return "gone";
    const request = ++requests;
    if (place !== options.getPlace() || (file !== null && !options.has(file))) {
      const files = await options.list(place);
      if (request !== requests) return "superseded";
      if (!Array.isArray(files) || (file !== null && !files.some((f) => f.path === file))) return "gone";
      if (place === options.getPlace()) await options.resync(files);
      else {
        moves++;
        await options.apply(place, files);
      }
    }
    return request === requests ? "there" : "superseded";
  };

  return { enter, visit };
}
