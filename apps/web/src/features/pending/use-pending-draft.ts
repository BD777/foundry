import { useState } from "react";
import type { ChatAttachment } from "@bd777/foundry-protocol";

export type PendingAnswer = { option: string } | { text: string };

interface PendingDraft {
  text?: string;
  replying?: boolean;
  attachments?: ChatAttachment[];
  answer?: PendingAnswer;
}

export type PendingDrafts = Map<string, PendingDraft>;

/** The item page owns these drafts across Details column and sheet mounts. */
export function usePendingDraft<K extends keyof PendingDraft>(
  drafts: PendingDrafts | undefined,
  id: string,
  field: K,
  initial: NonNullable<PendingDraft[K]>,
) {
  const [value, setValue] = useState<NonNullable<PendingDraft[K]>>(
    () => drafts?.get(id)?.[field] ?? initial,
  );
  const set = (value: NonNullable<PendingDraft[K]>) => {
    drafts?.set(id, { ...drafts.get(id), [field]: value });
    setValue(value);
  };
  return [value, set] as const;
}
