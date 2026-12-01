"use client";

import { createContext, useContext } from "react";

import { DEFAULT_ASSISTANT_NAME } from "@/lib/assistant-name";

/** The deployment's assistant display name, ASSISTANT_NAME on the server (src/app/w/[slug]/page.tsx). */
export const AssistantNameContext = createContext<string>(DEFAULT_ASSISTANT_NAME);

export function useAssistantName(): string {
  return useContext(AssistantNameContext);
}
