import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];

export type PlatformAdmin = Schema["PlatformAdmin"];
export type PlatformAdminList = Schema["PlatformAdmins"];
export type PlatformActivityEntry = Schema["PlatformActivityEntry"];
export type PlatformActivityPage = Schema["PlatformActivityPage"];
export type PlatformPerson = Schema["PlatformPerson"];
/** What GET /platform says the user may do. */
export type PlatformStanding = Schema["PlatformStanding"];

export interface PlatformAnswer<T> {
  /** 0 when the request got no answer. */
  status: number;
  body: Partial<T> & { error?: string };
}

/** What platformFetch takes: headers only as a plain object, as it adds its own. */
export type PlatformInit = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

/** A request to the API server's /platform, with its answer; it never throws. */
export async function platformFetch<T>(path: string, init?: PlatformInit): Promise<PlatformAnswer<T>> {
  try {
    const res = await fetch(`/api/platform${path}`, {
      cache: "no-store",
      ...init,
      headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers },
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as PlatformAnswer<T>["body"] };
  } catch {
    return { status: 0, body: {} };
  }
}

/** How to name a person: their name, else their email; null when neither is known. */
export const personName = (p: { name: string | null; email: string | null } | null): string | null =>
  p ? p.name || p.email : null;

/**
 * What the Admins section says above its list, if anything: that there is no
 * login, that nobody can add admins until the server names one, or that the
 * viewer can't.
 */
export function adminsNote(list: PlatformAdminList, login: boolean): "noLogin" | "nobodyNamed" | "readOnly" | null {
  if (!login) return "noLogin";
  if (list.managesAdmins) return null;
  return list.admins.some((a) => a.onServer) ? "readOnly" : "nobodyNamed";
}
