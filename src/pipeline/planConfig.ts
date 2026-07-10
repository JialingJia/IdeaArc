// ---------------------------------------------------------------------------
// planConfig — the config bridge between the backend scaffold planner and the
// shared, surface-agnostic ScaffoldConfig UI.
//
// The backend planner (/api/pipeline/plan) emits DECLARATIVE per-step config
// (preferredType, conceptGuidance, criteria, sourceStepIndices, …) plus, for the
// two option-card scaffolds, a hydrated selection (selectedIndex / selectedConcepts).
// The preview card edits configs in AnnotationConfig shape via ScaffoldConfig, so we
// need both directions:
//   planConfigToAnnotation  : planner declarative config  -> AnnotationConfig (edit)
//   normalizeStepConfig     : AnnotationConfig             -> execute-time config
// ---------------------------------------------------------------------------
import type { AnnotationConfig, FunctionType, PlanStep } from '../types';
import { metricsForSets } from '../types';

/** Default AnnotationConfig for a freshly-created step (mirrors the annotation
    store's defaultConfig and BaselineChat's defaultSkillConfig). */
export function defaultAnnotationConfig(type: FunctionType): AnnotationConfig {
    switch (type) {
        case 'frame':           return { type: 'frame', selectedIndex: -1, refinement: '' };
        case 'associate':       return { type: 'associate', seed: '' };
        case 'thinkOutsideBox': return { type: 'thinkOutsideBox', seed: '' };
        case 'elaborate':       return { type: 'elaborate', motivation: '', paperIds: [], paperObjects: [] };
        case 'decompose':       return { type: 'decompose', selectedConcepts: [], appendExplanations: true };
        case 'critique':        return { type: 'critique', mode: 'direct', selectedSets: ['research'], freeformPrompt: '' };
        case 'synthesize':      return { type: 'synthesize', selectedAnnotationIds: [], direction: '' };
    }
}

/**
 * Map the planner's declarative + hydrated per-step config onto the AnnotationConfig
 * the preview's Configure panel renders. `planSteps` lets a synthesize step resolve
 * sourceStepIndices -> step ids. Anything the planner didn't specify falls back to
 * the scaffold's defaults, so the card is always fully editable.
 */
export function planConfigToAnnotation(
    functionType: FunctionType,
    cfg: any,
    planSteps: { id: string }[],
): AnnotationConfig {
    cfg = cfg || {};
    switch (functionType) {
        case 'frame':
            return { type: 'frame', selectedIndex: typeof cfg.selectedIndex === 'number' ? cfg.selectedIndex : -1, refinement: cfg.refinement || '' };
        case 'decompose':
            return { type: 'decompose', selectedConcepts: Array.isArray(cfg.selectedConcepts) ? cfg.selectedConcepts : [], appendExplanations: cfg.appendExplanations ?? true };
        case 'elaborate':
            return { type: 'elaborate', motivation: cfg.motivation || '', paperIds: [], paperObjects: [] };
        case 'critique':
            // The planner's bespoke free-text criteria are summarized in the step's
            // rationale; the editable config defaults to a standard framework set that
            // the user can adjust (or switch to a freeform focus) before running.
            return { type: 'critique', mode: 'direct', selectedSets: ['research'], freeformPrompt: '' };
        case 'synthesize': {
            const ids = Array.isArray(cfg.sourceStepIndices)
                ? cfg.sourceStepIndices.map((i: number) => planSteps[i]?.id).filter(Boolean)
                : [];
            return { type: 'synthesize', selectedAnnotationIds: ids, direction: cfg.direction || '' };
        }
        case 'associate':
            return { type: 'associate', seed: cfg.seed || '' };
        case 'thinkOutsideBox':
            return { type: 'thinkOutsideBox', seed: cfg.seed || '' };
    }
}

/**
 * Normalize an edited AnnotationConfig into the config shape `_execute_one_step`
 * reads on the backend. `orderedSteps` + `stepIndex` let a synthesize step map its
 * selected step ids back to 0-based indices of EARLIER steps (records ordering).
 */
export function normalizeStepConfig(
    functionType: FunctionType,
    config: AnnotationConfig,
    orderedSteps: PlanStep[],
    stepIndex: number,
): Record<string, any> {
    const cfg = config as any;
    switch (functionType) {
        case 'frame':
            return { selectedIndex: typeof cfg.selectedIndex === 'number' ? cfg.selectedIndex : 0, refinement: cfg.refinement || '' };
        case 'decompose':
            return { selectedConcepts: cfg.selectedConcepts || [], appendExplanations: cfg.appendExplanations ?? true };
        case 'elaborate':
            return { motivation: cfg.motivation || '', articleIds: cfg.paperIds || [] };
        case 'critique': {
            const freeform = (cfg.freeformPrompt || '').trim();
            if (freeform) return { criteria: [{ name: 'Focus', description: freeform }] };
            return { criteria: metricsForSets(cfg.selectedSets || []) };
        }
        case 'synthesize': {
            const indices = (cfg.selectedAnnotationIds || [])
                .map((id: string) => orderedSteps.findIndex(s => s.id === id))
                .filter((i: number) => i >= 0 && i < stepIndex);
            return { sourceStepIndices: indices, direction: cfg.direction || '' };
        }
        case 'associate':
        case 'thinkOutsideBox':
            return { seed: cfg.seed || '' };
        default:
            return {};
    }
}
