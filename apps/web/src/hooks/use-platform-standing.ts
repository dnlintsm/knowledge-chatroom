"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { platformFetch, type PlatformStanding } from "@/lib/platform";

// The last answer, so a menu that opens again shows its entry right away while it asks.
let last: PlatformStanding | null = null;

/**
 * Whether this user is a platform admin, asked when the component mounts and
 * whenever the tab is looked at again, since admins come and go while a page is
 * open. `failed` holds the status when there is no answer to go by. The server
 * checks every request itself; this only decides what to offer.
 */
export function usePlatformStanding() {
  const [standing, setStanding] = useState(last);
  const [failed, setFailed] = useState<number | null>(null);
  const asked = useRef({ count: 0 });
  // Whether a request was refused and none has been allowed since.
  const doubted = useRef(false);

  const refresh = useCallback(async () => {
    const mine = ++asked.current.count;
    const { status, body } = await platformFetch<PlatformStanding>("");
    // A later request, or leaving the page, makes this answer out of date.
    if (mine !== asked.current.count) return;
    if (status === 200) {
      last = { admin: body.admin === true, managesAdmins: body.managesAdmins === true, newReports: body.newReports ?? null };
      setStanding(last);
      setFailed(null);
      return;
    }
    // Refused or signed out: no longer known to be one. Other failures say nothing about it.
    if (status === 401 || status === 403) setStanding((last = null));
    setFailed(status);
  }, []);

  /**
   * Tells the hook how another /platform request was answered. A refused one
   * forgets the role at once, here and for what opens next, then asks again: only
   * a new answer brings it back. When that answer is followed by another refusal,
   * the two disagree, so it stays forgotten until the tab is looked at again.
   */
  const answered = useCallback(
    (status: number) => {
      if (status !== 401 && status !== 403) {
        if (status === 200) doubted.current = false;
        return;
      }
      const again = doubted.current && last !== null;
      doubted.current = true;
      asked.current.count++;
      setStanding((last = null));
      setFailed(again ? status : null);
      if (!again) void refresh();
    },
    [refresh],
  );

  useEffect(() => {
    const requests = asked.current;
    const again = () => document.visibilityState === "visible" && void refresh();
    again();
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      requests.count++;
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [refresh]);

  return { standing, failed, answered, refresh };
}
