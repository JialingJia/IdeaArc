import frameDiagram from './tutorials/scaffold-frame.svg';
import associateDiagram from './tutorials/scaffold-associate.svg';
import thinkOutsideBoxDiagram from './tutorials/scaffold-think-outside-box.svg';
import elaborateDiagram from './tutorials/scaffold-elaborate.svg';
import decomposeDiagram from './tutorials/scaffold-decompose.svg';
import critiqueDiagram from './tutorials/scaffold-critique.svg';
import synthesizeDiagram from './tutorials/scaffold-synthesize.svg';
import ideaJourneyDiagram from './tutorials/idea-journey-diagram.svg';
import toolDemo from './tutorials/tool-demo.mov';
import { useState } from 'react';

// The seven scaffolding functions, in the diverge → converge arc (Guilford 1967:
// divergent production expands the idea space, convergent production narrows it).
// Each carries its own step-by-step diagram and the scaffold color from skills.ts.
type ScaffoldGroup = 'divergent' | 'convergent';
interface ScaffoldEntry {
    name: string;
    color: string;
    group: ScaffoldGroup;
    diagram: string;
    description: string;
    /** The situation the scaffold helps with (shown in both tutorial and cheatsheet). */
    whenToUse: string;
}

const scaffolds: ScaffoldEntry[] = [
    // ----- Divergent: expand the idea space -----
    {
        name: 'Frame',
        color: '#f59e0b',
        group: 'divergent',
        diagram: frameDiagram,
        description:
            'Turns a vague observation or loose note into a sharp, well-posed problem statement. It proposes the angle that best fits your idea — a study gap, a tension, an anomaly, a design goal, or whatever structure suits it — so the rest of your idea has something concrete to build on.',
        whenToUse:
            "Your idea is still a loose observation and you can't yet say what problem it solves.",
    },
    {
        name: 'Associate',
        color: '#14b8a6',
        group: 'divergent',
        diagram: associateDiagram,
        description:
            'Connects your idea outward to remote, cross-disciplinary concepts and analogies, surfacing links to other fields that spark new thinking. You can seed it with a field or analogy to reach toward, or let it choose.',
        whenToUse:
            "Your idea feels stuck inside one field and you want a fresh angle.",
    },
    {
        name: 'Think Outside the Box',
        color: '#3b82f6',
        group: 'divergent',
        diagram: thinkOutsideBoxDiagram,
        description:
            "Surfaces an unexamined assumption your idea rests on and breaks it open with a bold, unconventional reframe. You can name the assumption to overturn, or let it find the one worth challenging.",
        whenToUse:
            "Your idea feels predictable, or every option you see follows the same logic.",
    },
    {
        name: 'Elaborate',
        color: '#22c55e',
        group: 'divergent',
        diagram: elaborateDiagram,
        description:
            'Expands a selected part with concrete detail, grounded in the literature. Attach reference papers to steer what it draws on, and give it a motivation to focus the expansion.',
        whenToUse:
            "A point in your idea is thin, vague, or not yet backed by literature.",
    },
    // ----- Convergent: narrow the idea space -----
    {
        name: 'Decompose',
        color: '#8b5cf6',
        group: 'convergent',
        diagram: decomposeDiagram,
        description:
            'Unpacks a broad, umbrella concept into sharper, more specific sub-concepts, and surfaces the theoretical frameworks the concept connects to so you can ground the breakdown.',
        whenToUse:
            "A key term in your idea (e.g. \"trust\", \"creativity\", \"values\") covers too much to study as one thing.",
    },
    {
        name: 'Critique',
        color: '#ef4444',
        group: 'convergent',
        diagram: critiqueDiagram,
        description:
            'Stress-tests the idea against criteria you define (e.g. novelty, feasibility, impact) and gaps in the literature — either against a standard evaluation framework or a freeform prompt aimed at one argument.',
        whenToUse:
            "Your idea feels promising and you want to find its weak spots before someone else does.",
    },
    {
        name: 'Synthesize',
        color: '#ec4899',
        group: 'convergent',
        diagram: synthesizeDiagram,
        description:
            'Folds several parts of your idea inward into one unified, stronger idea. You can steer what it produces, such as a research gap, a unifying framework, a theoretical construct, and more.',
        whenToUse:
            "You have several promising pieces and want the single idea that ties them together.",
    },
];

const GROUP_META: Record<ScaffoldGroup, { label: string; blurb: string }> = {
    divergent: {
        label: 'Divergent — expand the space',
        blurb: 'These four open your idea up: they pose new problems, reach for outside connections, question assumptions, and add depth.',
    },
    convergent: {
        label: 'Convergent — narrow the space',
        blurb: 'These three sharpen and consolidate: they break concepts apart to inspect them, pressure-test claims, and fuse threads into one idea.',
    },
};

// The workspace-specific half of the tutorial: what the surface is and how a
// single scaffold is invoked on it. Everything below this (the seven functions,
// the trajectory diagram) is shared verbatim between the variants. The
// cheatsheets are for the plain chat and the plain editor: neither has a scaffold UI,
// so only their intro differs (and they skip the demo video). They deliberately offer no example prompts: the
// study observes how participants phrase the scaffolds themselves.
type Variant = 'editor' | 'chat' | 'cheatsheet' | 'editor-cheatsheet';

export function TutorialView({
    variant = 'editor',
    onGetStarted,
}: {
    variant?: Variant;
    /** When provided (standalone landing page), render "Get started" call-to-action buttons. */
    onGetStarted?: () => void;
}) {
    const [zoomedSrc, setZoomedSrc] = useState<string | null>(null);
    const groups: ScaffoldGroup[] = ['divergent', 'convergent'];
    const cheatsheet = variant === 'cheatsheet' || variant === 'editor-cheatsheet';

    return (
        <div className="tutorial-view">
            <div className="tutorial-inner">
                {onGetStarted && (
                    <div className="tutorial-cta-bar">
                        <span className="tutorial-cta-hint">
                            A quick tour of how the scaffolding moves work.
                        </span>
                        <button type="button" className="tutorial-cta" onClick={onGetStarted}>
                            Get started →
                        </button>
                    </div>
                )}
                <h2 className="tutorial-section-title">What this is</h2>
                {variant === 'editor-cheatsheet' ? (
                    <>
                        <p className="tutorial-intro">
                            This is a writing workspace for developing research ideas. You draft and revise
                            your idea as a normal document.
                        </p>
                        <p className="tutorial-intro">
                            Below are seven <strong>scaffolding moves</strong>, common ways to develop a
                            research idea. Use them as a guide: whenever one fits where your idea is, try
                            it in your own writing.
                        </p>
                    </>
                ) : cheatsheet ? (
                    <>
                        <p className="tutorial-intro">
                            This is a chat workspace for developing research ideas. You think your idea out loud
                            in conversation with the AI assistant, which can push it forward by sharpening,
                            expanding, combining, or evaluating what you've said.
                        </p>
                        <p className="tutorial-intro">
                            Below are seven <strong>scaffolding moves</strong>, common ways to develop a
                            research idea. Use them as a guide: whenever one fits where your idea is, ask the
                            assistant for it in your own words.
                        </p>
                    </>
                ) : variant === 'chat' ? (
                    <>
                        <p className="tutorial-intro">
                            This is a chat workspace for developing research ideas. You think your idea
                            out loud in conversation, then call on AI <strong>scaffolding moves</strong> to push
                            it forward by sharpening, expanding, combining, or evaluating what you've
                            said, always grounded in your own words and the literature.
                        </p>
                        <p className="tutorial-intro">
                            Every move follows the same three-step pattern, all from the message box:
                        </p>
                        <ol className="tutorial-steps">
                            <li>
                                <strong>Invoke</strong> — type <code>/</code> in the message box to open the menu
                                of scaffolding moves, then pick one (arrow keys and Enter, or click). The
                                chosen move appears as a chip in the composer and colors the message it produces.
                            </li>
                            <li>
                                <strong>Set it up — right in the composer.</strong> Type your own direction or
                                focus, or pick from the AI-suggested options that appear. Some moves ask you
                                to point at what to work on: <strong>highlight a passage</strong> in a message
                                (Decompose), <strong>select messages</strong> to combine (Synthesize), or
                                <strong> search papers</strong> to attach (Elaborate). By default a move works
                                on the recent conversation; to point it at one specific reply, mark that reply
                                with <em>Use as target</em>.
                            </li>
                            <li>
                                <strong>Execute</strong> — send. The result comes back as a new message in the
                                conversation, and your idea's trajectory is recorded so you can revisit any step.
                            </li>
                        </ol>
                    </>
                ) : (
                    <>
                        <p className="tutorial-intro">
                            This is a writing workspace for developing research ideas. You draft your idea
                            as a normal document, then call on AI <strong>scaffolding moves</strong> to push
                            specific parts of it forward by sharpening, expanding, combining, or evaluating
                            what you've written, always grounded in your own text and the literature.
                        </p>
                        <p className="tutorial-intro">
                            Every move follows the same three-step pattern:
                        </p>
                        <ol className="tutorial-steps">
                            <li>
                                <strong>Invoke</strong> — on an empty line, type <code>/</code> to open the menu
                                of scaffolding moves, then pick one (arrow keys and Enter, or click).
                            </li>
                            <li>
                                <strong>Set it up</strong> — type your own direction or focus, or pick from the
                                AI-suggested options that appear. A move works on the paragraph above the line;
                                to point it somewhere else, <strong>highlight a passage</strong> in the document.
                                For Synthesize, hover over paragraphs and <strong>select</strong> the ones to
                                combine; for Elaborate, you can <strong>search papers</strong> to attach.
                            </li>
                            <li>
                                <strong>Execute</strong> — press Enter or <strong>Run</strong>. The result appears as a labeled block in your
                                document: <strong>Keep</strong> turns it into regular text, and
                                <strong> Discard</strong> removes it.
                            </li>
                        </ol>
                    </>
                )}

                {/* The demo video shows the scaffold UI, which the plain chat does not have. */}
                {!cheatsheet && (
                    <>
                        <p className="tutorial-intro">
                            {variant === 'editor'
                                ? 'See the full flow in action (shown in the chat; the menu works the same way here):'
                                : 'See the full flow in action:'}
                        </p>
                        <video
                            className="tutorial-video"
                            src={toolDemo}
                            controls
                            playsInline
                            preload="metadata"
                        />
                    </>
                )}

                <h2 className="tutorial-section-title">The seven scaffolding moves</h2>
                <p className="tutorial-intro">
                    The scaffolds come in two families, following the two modes of creative thinking
                    (Guilford, 1967). <strong>Divergent</strong> scaffolds expand your idea space;
                    <strong> convergent</strong> scaffolds narrow it back down. A rough idea usually
                    grows by moving between the two.
                </p>

                {groups.map(group => (
                    <div key={group} className="tutorial-scaffold-group">
                        <h3 className="tutorial-group-title">{GROUP_META[group].label}</h3>
                        <p className="tutorial-group-blurb">{GROUP_META[group].blurb}</p>
                        {scaffolds
                            .filter(s => s.group === group)
                            .map(s => (
                                <div key={s.name} className="tutorial-scaffold-step">
                                    <img
                                        src={s.diagram}
                                        alt={`${s.name} shown as an input-to-output transformation.`}
                                        className="tutorial-scaffold-diagram"
                                        onClick={() => setZoomedSrc(s.diagram)}
                                        title="Click to enlarge"
                                    />
                                    <div className="tutorial-scaffold-copy">
                                        <h4 className="tutorial-scaffold-name" style={{ color: s.color }}>
                                            <span
                                                className="tutorial-scaffold-dot"
                                                style={{ background: s.color }}
                                            />
                                            {s.name}
                                        </h4>
                                        <p>{s.description}</p>
                                        <p className="tutorial-scaffold-when">
                                            <strong>When to use:</strong> {s.whenToUse}
                                        </p>
                                    </div>
                                </div>
                            ))}
                    </div>
                ))}

                <h2 className="tutorial-section-title">Chaining scaffolds into an idea trajectory</h2>
                <p className="tutorial-intro">
                    No single scaffold develops an idea on its own. The power comes from <strong>chaining</strong> them:
                    the text one move produces becomes the passage you hand to the next, so each move builds on
                    the state the previous move left behind. A rough note grows into a developed idea through a
                    sequence of these small, deliberate steps.
                </p>
                <p className="tutorial-intro">
                    The diagram below traces one such <strong>idea trajectory</strong>. A single <strong>initial idea</strong> branches
                    as divergent scaffolds open it up in different directions, and the branches gradually converge, through
                    convergent scaffolds, into a <strong>validated idea</strong>.
                </p>
                <img
                    src={ideaJourneyDiagram}
                    alt="A developing-idea graph. An initial idea branches in two directions: decompose splits it into sub-concepts and one is elaborated into a main point, while frame reframes it into a problem that is then elaborated and grounded in prior work. Synthesize merges the elaborated sub-concept and the grounded prior work into one construct, and critique stress-tests that construct into a validated idea."
                    className="tutorial-diagram tutorial-diagram-wide"
                    onClick={() => setZoomedSrc(ideaJourneyDiagram)}
                    title="Click to enlarge"
                />
                <p className="tutorial-caption">
                    Each node is a state of your idea drawn with that scaffold's own glyph, and each
                    colored arrow is the move that produced it. <strong style={{ color: '#8b5cf6' }}>Decompose</strong> fans
                    the initial idea into sub-concepts; <strong style={{ color: '#22c55e' }}>Elaborate</strong> expands
                    a chosen sub-concept into a main point and, on the other branch, grounds the
                    <strong style={{ color: '#f59e0b' }}> reframed</strong> problem in prior work;
                    <strong style={{ color: '#ec4899' }}> Synthesize</strong> fuses those two strands into a single
                    construct; and <strong style={{ color: '#ef4444' }}>Critique</strong> stress-tests that construct
                    into a validated idea. Notice that every arrow starts from text an earlier scaffold wrote — that
                    is what chaining means in practice. The exact path is up to you: the same seven moves compose
                    into as many trajectories as there are ideas.
                </p>

                {/* <h2 className="tutorial-section-title">Suggest</h2>
                <p className="tutorial-intro">
                    Not sure where to apply a move? <strong>Suggest</strong> reads your whole document
                    and recommends a set of moves for you: pairing specific passages with the scaffolding
                    move that would help most, each with a short rationale. Suggestions appear as inline
                    ghost highlights you can hover to read; apply them one at a time to build on the
                    recommended direction, or regenerate for a different set.
                </p> */}

                {onGetStarted && (
                    <div className="tutorial-cta-footer">
                        <button
                            type="button"
                            className="tutorial-cta tutorial-cta--lg"
                            onClick={onGetStarted}
                        >
                            Get started →
                        </button>
                    </div>
                )}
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
