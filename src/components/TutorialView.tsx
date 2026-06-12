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
        description: 'Evalute the idea based on criteria you define (e.g. novelty, feasibility, impact) and gaps in the literature.',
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
                        <strong>Execute</strong> — run it. The result is woven back into your document as a
                        new version, and your idea's trajectory is recorded so you can revisit any step.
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

                <h2 className="tutorial-section-title">Suggest</h2>
                <p className="tutorial-intro">
                    Not sure where to apply a function? <strong>Suggest</strong> reads your whole document
                    and recommends a set of moves for you: pairing specific passages with the scaffolding
                    function that would help most, each with a short rationale. Suggestions appear as inline
                    ghost highlights you can hover to read; apply them all into a fresh tab to explore the
                    recommended direction, or regenerate for a different set.
                </p>
            </div>
        </div>
    );
}
