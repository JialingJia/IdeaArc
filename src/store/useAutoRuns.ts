import { create } from 'zustand';
import type { AutoRun } from '../autoRun';
import type { RefEntry } from '../types';

export interface AutoRunEntry { tabId: string; run: AutoRun; refs: RefEntry[]; live: boolean }

/** Auto runs in the editor, by run id. The document only holds a block with the id
    (see AutoRunNode); progress lives here, so a run carries on whichever document is open. */
export const useAutoRuns = create<{
    runs: Record<string, AutoRunEntry>;
    setRun: (id: string, entry: AutoRunEntry | null) => void;
}>(set => ({
    runs: {},
    setRun: (id, entry) => set(({ runs: { [id]: _old, ...others } }) => ({ runs: entry ? { ...others, [id]: entry } : others })),
}));
