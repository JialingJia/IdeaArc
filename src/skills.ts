import type { FunctionType } from './types';
import { FUNCTION_DESCRIPTIONS } from './types';

// ---------------------------------------------------------------------------
// Scaffold "skill" registry — the SINGLE source of truth shared by both the
// editor (/scaffold: FloatingAnnotationMenu, AnnotationSidebar, DocumentEditor)
// and the chat (/chat: skill bar + customize popovers). Keeping the set, labels,
// grouping, colors, and backend op names here is what keeps the two surfaces
// consistent — nothing about a scaffold should be hard-coded elsewhere.
//
// The seven scaffolds are organized by the two thinking patterns they support
// (Guilford 1967, divergent vs. convergent production). Divergent scaffolds
// expand the idea space; convergent scaffolds narrow it. Ordering below follows
// the natural diverge → converge arc.
// ---------------------------------------------------------------------------

export type SkillGroup = 'divergent' | 'convergent';

/** How the CHAT surface delivers a skill's result (the editor is always
    annotation → configure → pipeline card):
    - 'option-card': seed op returns options rendered as clickable cards; picking
      one runs the finalize op.
    - 'prose': streams a persona reply into the thread.
    - 'config-card': the shared config component (popover) is filled first, then a
      single structured result card is produced. */
export type SkillInteraction = 'option-card' | 'prose' | 'config-card';

export interface Skill {
    key: FunctionType;
    label: string;
    group: SkillGroup;
    color: string;
    description: string;
    /** One-line conceptual/theoretical grounding, shown as guidance. */
    theoryRoot: string;
    /** Backend operation name used by the CHAT surface. */
    backendOp: string;
    /** Backend operation used by the EDITOR annotation pipeline (node-producing).
        Defaults to `backendOp` when the same op serves both surfaces. */
    editorBackendOp: string;
    interaction: SkillInteraction;
}

export const SKILLS: Skill[] = [
    // ----- Divergent (expand the space) -----
    {
        key: 'frame',
        label: 'Frame',
        group: 'divergent',
        color: '#f59e0b', // amber
        description: FUNCTION_DESCRIPTIONS.frame,
        theoryRoot: 'Problem finding & framing (Getzels & Csikszentmihalyi 1976; Schön 1983; Dorst 2011)',
        backendOp: 'frame',
        editorBackendOp: 'frame',
        interaction: 'option-card',
    },
    {
        key: 'associate',
        label: 'Associate',
        group: 'divergent',
        color: '#14b8a6', // teal
        description: FUNCTION_DESCRIPTIONS.associate,
        theoryRoot: 'Associative & bisociative creativity (Mednick 1962; Koestler 1964; Gentner 1983)',
        backendOp: 'associate',
        editorBackendOp: 'associate-node',
        interaction: 'config-card',
    },
    {
        key: 'thinkOutsideBox',
        label: 'Think Outside the Box',
        group: 'divergent',
        color: '#3b82f6', // blue
        description: FUNCTION_DESCRIPTIONS.thinkOutsideBox,
        theoryRoot: 'Lateral thinking & breaking mental set (De Bono 1967; Duncker 1945)',
        backendOp: 'think-outside-the-box',
        editorBackendOp: 'think-outside-the-box-node',
        interaction: 'config-card',
    },
    {
        key: 'elaborate',
        label: 'Elaborate',
        group: 'divergent',
        color: '#22c55e', // green
        description: FUNCTION_DESCRIPTIONS.elaborate,
        theoryRoot: 'Elaboration in divergent thinking (Guilford 1967; Torrance 1966)',
        backendOp: 'elaborate',
        editorBackendOp: 'elaborate',
        interaction: 'config-card',
    },
    // ----- Convergent (narrow the space) -----
    {
        key: 'decompose',
        label: 'Decompose',
        group: 'convergent',
        color: '#8b5cf6', // violet
        description: FUNCTION_DESCRIPTIONS.decompose,
        theoryRoot: 'Analytic decomposition (Simon 1969; Bloom 1956)',
        backendOp: 'decompose',
        editorBackendOp: 'decompose',
        interaction: 'option-card',
    },
    {
        key: 'critique',
        label: 'Critique',
        group: 'convergent',
        color: '#ef4444', // red
        description: FUNCTION_DESCRIPTIONS.critique,
        theoryRoot: 'Falsification & evaluative judgment (Popper 1963; Wallas 1926)',
        backendOp: 'critique',
        editorBackendOp: 'critique',
        interaction: 'config-card',
    },
    {
        key: 'synthesize',
        label: 'Synthesize',
        group: 'convergent',
        color: '#ec4899', // pink
        description: FUNCTION_DESCRIPTIONS.synthesize,
        theoryRoot: 'Combinational creativity & conceptual blending (Boden 1990; Fauconnier & Turner 2002)',
        backendOp: 'synthesize',
        editorBackendOp: 'synthesize',
        interaction: 'config-card',
    },
];

export const DIVERGENT_SKILLS = SKILLS.filter(s => s.group === 'divergent');
export const CONVERGENT_SKILLS = SKILLS.filter(s => s.group === 'convergent');

export const skillByKey: Record<FunctionType, Skill> = SKILLS.reduce((acc, s) => {
    acc[s.key] = s;
    return acc;
}, {} as Record<FunctionType, Skill>);

/** Per-scaffold color map, keyed by FunctionType — replaces the ad-hoc maps that
    used to live in DocumentEditor / FloatingAnnotationMenu. */
export const SKILL_COLORS: Record<FunctionType, string> = SKILLS.reduce((acc, s) => {
    acc[s.key] = s.color;
    return acc;
}, {} as Record<FunctionType, string>);

export const GROUP_LABELS: Record<SkillGroup, string> = {
    divergent: 'Divergent',
    convergent: 'Convergent',
};
