import { runAutoMode, type AutoAnswer, type AutoRunOptions } from './autoRun';
import { runAgentOperation } from './services/api';
import { logOutputRender, logUserInput } from './services/logger';
import { useUiStore } from './store/useUiStore';

interface Options extends Omit<AutoRunOptions, 'call' | 'choose' | 'onBrief' | 'onStep'> {
    /** The tab the run belongs to in the study log, and its title there. */
    tabId: string | null;
    tabTitle: string;
    /** Id of the final idea, which links it to the user's Keep/Discard in the log. */
    finalId: string;
    /** Guided mode: resolves with the user's answer to the pick on screen. */
    waitForAnswer: () => Promise<AutoAnswer>;
}

/** Run auto mode against the backend and log it. Shared by the chat and the editor. */
export async function startAutoRun({ tabId, tabTitle, finalId, waitForAnswer, ...options }: Options) {
    const { mode } = options;
    const outcome = await runAutoMode({
        ...options,
        call: async (body, onStatus, signal) => {
            const data = await runAgentOperation(body, onStatus, signal);
            if (data.graphDelta) useUiStore.getState().setGraphDelta(data.graphDelta);
            return data;
        },
        choose: async (choice) => {
            const answer = await waitForAnswer();
            logUserInput(tabId, tabTitle, { query: choice.question, scaffold: 'auto', scaffoldAction: { mode, choice, answer } });
            return answer;
        },
        onBrief: (brief) =>
            logOutputRender(tabId, tabTitle, { response: brief.idea, resultType: 'auto_brief', scaffold: 'auto', auto: { pick: brief.title, reason: brief.direction } }),
        onStep: ({ move, pick, reason, result }) =>
            logOutputRender(tabId, tabTitle, { response: result, resultType: 'auto_step', scaffold: move, auto: { pick, reason } }),
    });
    const { run, final } = outcome;
    if (final) {
        const verdict = !final.weakOn ? 'not critiqued' : final.weakOn.length ? `weak on ${final.weakOn.join(', ')}` : 'met all criteria';
        logOutputRender(tabId, tabTitle, {
            response: final.text, resultType: 'auto_final', resultId: finalId, auto: { pick: '', reason: `${run.status}; ${verdict}` },
        });
    }
    return outcome;
}
