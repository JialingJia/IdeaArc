import startVideo from './tutorials/Start.mp4';
import frameVideo from './tutorials/Frame.mp4';
import distillVideo from './tutorials/Distill.mp4';
import elaborateVideo from './tutorials/Elaborate.mp4';
import synthesizeVideo from './tutorials/Synthesis.mp4';
import inferVideo from './tutorials/Infer.mp4';
import critiqueVideo from './tutorials/Critique.mp4';
import pipelineVideo from './tutorials/Pipeline.mp4';
import suggestVideo from './tutorials/Suggest.mp4';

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
        description: 'Combines several annotated parts of your document into one unified, stronger idea, resolving overlaps and tensions between them.',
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
        text: 'Use Synthesize to combine annotated parts into one unified, stronger idea.',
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

export function TutorialView() {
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
                    Follow along step by step — each clip shows one move in a typical idea-development flow.
                </p>
                <ol className="tutorial-walkthrough">
                    {steps.map((step, i) => (
                        <li key={step.name} className="tutorial-step">
                            <div className="tutorial-step-head">
                                <span className="tutorial-step-num">{i + 1}</span>
                                <h3 className="tutorial-step-name">{step.name}</h3>
                            </div>
                            <p className="tutorial-step-text">{step.text}</p>
                            <video
                                src={step.video}
                                controls
                                preload="metadata"
                                playsInline
                                className="tutorial-video"
                            />
                        </li>
                    ))}
                </ol>
            </div>
        </div>
    );
}
