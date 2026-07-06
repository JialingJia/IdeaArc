import startVideo from './tutorials/Start.mp4';
import frameVideo from './tutorials/Frame.mp4';
import distillVideo from './tutorials/Distill.mp4';
import elaborateVideo from './tutorials/Elaborate.mp4';
import synthesizeVideo from './tutorials/Synthesis.mp4';
import inferVideo from './tutorials/Infer.mp4';
import critiqueVideo from './tutorials/Critique.mp4';
import pipelineVideo from './tutorials/Pipeline.mp4';
import suggestVideo from './tutorials/Suggest.mp4';
import scaffoldsDiagram from './tutorials/scaffolds-diagram.svg';
import ideaJourneyDiagram from './tutorials/idea-journey-diagram.svg';
import { useState } from 'react';

const functions = [
    {
        name: 'Frame',
        description: 'Turns a vague observation or loose note into a sharp, well-posed problem statement so the rest of your idea has something concrete to build on.',
    },
    {
        name: 'Distill',
        description: 'Unpacks a broad concept into sharper, more specific sub-concepts, and surfaces the theoretical frameworks the concept connects to.',
    },
    {
        name: 'Elaborate',
        description: 'Expands a highlighted part with concrete detail, grounded in the literature. You can attach reference papers to steer what it draws on.',
    },
    {
        name: 'Synthesize',
        description: 'Combines several annotated parts of your document into one unified idea. You can steer what it produces, such as a research gap, a unifying framework, a theoretical construct, and more.',
    },
    {
        name: 'Infer',
        description: 'Derives the downstream pieces of a research project from your idea, such as research questions, hypotheses, methods, or expected contributions.',
    },
    {
        name: 'Critique',
        description: 'Evaluate the idea based on criteria you define (e.g. novelty, feasibility, impact) and gaps in the literature.',
    },
];

// Reference data for the per-step copy; retained for future use, not currently rendered.
const steps = [
    {
        name: 'Get started',
        video: startVideo,
        text: 'Write down your initial thoughts about a research idea.',
    },
    {
        name: 'Frame',
        video: frameVideo,
        text: 'Use Frame to sharpen the problem statement. You can freely steer the problem angle — as a study gap, a tension, an anomaly, or a design problem.',
    },
    {
        name: 'Distill',
        video: distillVideo,
        text: 'Use Distill to decompose a high-level theme or concept into sub-concepts. You can ground this decomposition in a relevant theoretical framework.',
    },
    {
        name: 'Elaborate',
        video: elaborateVideo,
        text: 'Use Elaborate to expand a highlighted, ambiguous part with concrete detail. You can freely steer the direction of the elaboration.',
    },
    {
        name: 'Synthesize',
        video: synthesizeVideo,
        text: 'Use Synthesize to combine annotated parts into one unified idea. You can freely steer what it produces, such as a research gap, a unifying framework, a theoretical construct, and more.',
    },
    {
        name: 'Infer',
        video: inferVideo,
        text: 'Use Infer to generate concrete research components — research questions, methodology, contributions, and more. You can freely steer generation toward a specific direction.',
    },
    {
        name: 'Critique',
        video: critiqueVideo,
        text: 'Use Critique to evaluate the current idea, tailoring the evaluation criteria to your specific field.',
    },
    {
        name: 'Pipeline',
        video: pipelineVideo,
        text: 'Use Pipeline to plan how your idea iterates. You can freely reorder steps and add pauses to streamline the operations.',
    },
    {
        name: 'Suggest',
        video: suggestVideo,
        text: 'Use Suggest to explore AI-recommended directions.',
    },
];
void steps; // retained for future use; referenced to satisfy noUnusedLocals

export function TutorialView() {
    const [zoomedSrc, setZoomedSrc] = useState<string | null>(null);
    return (
        <div className="tutorial-view">
            <div className="tutorial-inner">
                <h2 className="tutorial-section-title">What this is</h2>
                <p className="tutorial-intro">
                    This is a writing workspace for developing research ideas. You draft your idea
                    as a normal document, then call on AI <strong>scaffolding functions</strong> to push
                    specific parts of it forward by sharpening, expanding, combining, or evaluating
                    what you've written, always grounded in your own text and the literature.
                </p>
                <p className="tutorial-intro">
                    Every function follows the same three-step pattern:
                </p>
                <ol className="tutorial-steps">
                    <li>
                        <strong>Annotate</strong> — highlight the passage you want to work on. A small
                        menu of scaffolding functions appears above your selection.
                    </li>
                    <li>
                        <strong>Configure</strong> — pick a function to annotate the passage, then refine
                        its options in the side panel (e.g. which sub-concepts to keep, which papers to
                        ground in, which critique criteria to apply).
                    </li>
                    <li>
                        <strong>Execute</strong> — run it. The result is woven back into your document
                        as a new version, and your idea's trajectory is recorded so you can revisit any step.
                    </li>
                </ol>

                <h2 className="tutorial-section-title">Scaffolding Functions</h2>
                <img
                    src={scaffoldsDiagram}
                    alt="The six scaffolding functions shown as input-to-output transformations: frame and elaborate and critique each map one part to one result, distill and infer fan one part out into many, and synthesize merges several parts into one."
                    className="tutorial-diagram"
                    onClick={() => setZoomedSrc(scaffoldsDiagram)}
                    title="Click to enlarge"
                />
                <p className="tutorial-caption">
                    Each function is a different kind of move. The arrow on the right shows its shape:
                    one&nbsp;→&nbsp;one sharpens or expands in place, one&nbsp;→&nbsp;many fans a part out,
                    and many&nbsp;→&nbsp;one combines several parts into a single idea.
                </p>
                <dl className="tutorial-function-list">
                    {functions.map(fn => (
                        <div key={fn.name} className="tutorial-function">
                            <dt>{fn.name}</dt>
                            <dd>{fn.description}</dd>
                        </div>
                    ))}
                </dl>

                <h2 className="tutorial-section-title">Pipeline</h2>
                <p className="tutorial-intro">
                    Once you've annotated several parts, the <strong>Pipeline</strong> tab turns them into an
                    ordered plan for iterating your idea. Drag to reorder the steps, add breakpoints to pause
                    between them, and run the whole sequence in one pass — each step's output feeds into the
                    next, so the operations build on one another.
                </p>
                <p className="tutorial-intro">
                    Chaining the scaffolds is how a rough note grows into a developed idea. The diagram below
                    traces one such path: a single <strong>initial idea</strong> branches as you apply different
                    scaffolds, and the branches gradually converge into an <strong>idea brief</strong>.
                </p>
                <img
                    src={ideaJourneyDiagram}
                    alt="A developing-idea graph. An initial idea branches in two directions: distill splits it into sub-concepts and one is elaborated into a main point, while frame reframes it into a problem that is then elaborated and grounded in prior work. Synthesize merges the elaborated sub-concept and the grounded prior work into one construct, and infer derives the study components that make up the idea brief."
                    className="tutorial-diagram tutorial-diagram-wide"
                    onClick={() => setZoomedSrc(ideaJourneyDiagram)}
                    title="Click to enlarge"
                />
                <p className="tutorial-caption">
                    Each node is a state of your idea drawn with that scaffold's own glyph, and each
                    colored arrow is the move that produced it. <strong style={{ color: '#8b5cf6' }}>Distill</strong> fans
                    the initial idea into sub-concepts; <strong style={{ color: '#10b981' }}>Elaborate</strong> expands
                    a chosen sub-concept into a main point and, on the other branch, grounds the
                    <strong style={{ color: '#f59e0b' }}> reframed</strong> problem in prior work;
                    <strong style={{ color: '#ec4899' }}> Synthesize</strong> fuses those two strands into a single
                    construct; and <strong style={{ color: '#0891b2' }}>Infer</strong> turns that construct into the
                    research questions, methods, and contributions of the brief. The exact path is up to
                    you — this is just one way the moves compose.
                </p>

                <h2 className="tutorial-section-title">Suggest</h2>
                <p className="tutorial-intro">
                    Not sure where to apply a function? <strong>Suggest</strong> reads your whole document
                    and recommends a set of moves for you: pairing specific passages with the scaffolding
                    function that would help most, each with a short rationale. Suggestions appear as inline
                    ghost highlights you can hover to read; apply them all into a fresh tab to explore the
                    recommended direction, or regenerate for a different set.
                </p>

                <h2 className="tutorial-section-title">Walkthrough</h2>
                <p className="tutorial-intro">
                    The video tutorial shows one move step by step in an idea-development flow.
                </p>
                <div className="tutorial-video">
                    <iframe
                        src="https://www.youtube.com/embed/eN9LqzYNACQ"
                        title="Walkthrough video tutorial"
                        frameBorder="0"
                        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                        allowFullScreen
                    />
                </div>
            </div>

            {zoomedSrc && (
                <div
                    className="tutorial-lightbox"
                    onClick={() => setZoomedSrc(null)}
                    role="dialog"
                    aria-modal="true"
                >
                    <button
                        type="button"
                        className="tutorial-lightbox-close"
                        onClick={() => setZoomedSrc(null)}
                        aria-label="Close enlarged diagram"
                    >
                        ×
                    </button>
                    <img
                        src={zoomedSrc}
                        alt="Enlarged diagram."
                        className="tutorial-lightbox-img"
                        onClick={e => e.stopPropagation()}
                    />
                </div>
            )}
        </div>
    );
}
