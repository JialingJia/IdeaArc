import demoVideo from '../demo.mp4';

const functions = [
    {
        name: 'Distill',
        description: 'Breaks a broad, highlighted concept down into lower-level sub-concepts organized by domain.',
    },
    {
        name: 'Elevate',
        description: 'Zooms out from narrowly framed concepts and reconnects them to a broader research agenda or higher-level theme.',
    },
    {
        name: 'Rephrase',
        description: 'Rewrites a highlighted passage according to a user-specified instruction.',
    },
    {
        name: 'Elaborate',
        description: 'Expands a seed idea into a full idea brief, including problem statement, related work, and study plan, grounded in retrieved literature.',
    },
    {
        name: 'Reframe',
        description: 'Repositions the idea from alternative stakeholder or disciplinary perspectives, generating a revised version of the full idea brief.',
    },
    {
        name: 'Associate',
        description: 'Explores structural analogies between the current idea and mechanisms from other fields, developing the connection and producing a revised idea.',
    },
    {
        name: 'Think Outside the Box',
        description: 'Challenges the foundational assumptions underlying the idea and pushes it toward more transformative directions through adversarial dialogue.',
    },
    {
        name: 'Critique',
        description: 'Evaluates the current idea brief against researcher-specified criteria (e.g., novelty, feasibility, impact) and returns structured feedback.',
    },
];

export function TutorialView() {
    return (
        <div className="tutorial-view">
            <div className="tutorial-inner">
                <h2 className="tutorial-section-title">Quick Demo</h2>
                <video src={demoVideo} controls className="tutorial-video" />

                <h2 className="tutorial-section-title">Scaffolding Functions</h2>
                <dl className="tutorial-function-list">
                    {functions.map(fn => (
                        <div key={fn.name} className="tutorial-function">
                            <dt>{fn.name}</dt>
                            <dd>{fn.description}</dd>
                        </div>
                    ))}
                </dl>

                <h2 className="tutorial-section-title">Ideation Trajectory Panel</h2>
                <dl className="tutorial-function-list">
                    <div className="tutorial-function">
                        <dt>Node</dt>
                        <dd>Rename an idea version to give it a meaningful label.</dd>
                    </div>
                    <div className="tutorial-function">
                        <dt>Trajectory</dt>
                        <dd>Track your idea's evolution over time and revert to any earlier version.</dd>
                    </div>
                </dl>
            </div>
        </div>
    );
}
