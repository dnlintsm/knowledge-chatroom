"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PlatformPerson } from "@/lib/platform";
import { usePlatformApi } from "./platform-page";

/**
 * Finds someone by the exact email they signed in with, for the platform
 * page's dialogs. Editing the email takes back who was found, so what is
 * confirmed is always who is shown.
 */
export function FindPerson({
  disabled,
  onFound,
}: {
  disabled: boolean;
  onFound: (person: PlatformPerson | null) => void;
}) {
  const t = useTranslations("platform");
  const api = usePlatformApi();
  const [email, setEmail] = useState("");
  const [finding, setFinding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const find = async (e: React.FormEvent) => {
    e.preventDefault();
    setFinding(true);
    setError(null);
    onFound(null);
    const { status, body } = await api<{ user: PlatformPerson }>(`/users?email=${encodeURIComponent(email.trim())}`);
    setFinding(false);
    if (status === 200 && body.user) onFound(body.user);
    else setError(body.error || t("findFailed"));
  };
  return (
    <form onSubmit={find} className="mb-3">
      <label htmlFor={id} className="mb-1 block text-xs font-medium">
        {t("email")}
      </label>
      <div className="flex gap-2">
        <Input
          id={id}
          type="email"
          value={email}
          disabled={finding || disabled}
          onChange={(e) => {
            setEmail(e.target.value);
            setError(null);
            onFound(null);
          }}
          placeholder={t("emailHint")}
          className="h-8 flex-1"
        />
        <Button type="submit" size="sm" variant="outline" disabled={finding || disabled || !email.trim()}>
          {t("find")}
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-500">
          {error}
        </p>
      )}
    </form>
  );
}
