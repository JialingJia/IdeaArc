// Ready-made example research ideas surfaced by the "Example" dropdown during the
// tool-learning phase of a study session. Defined once here and reused by both the
// editor (DocumentEditor) and the chat (BaselineChat) surfaces so the two stay in sync.

export interface ExampleIdea {
    title: string;
    paragraphs: string[];
}

export const EXAMPLE_IDEAS: ExampleIdea[] = [
    {
        title: 'Value-Aligned Research Ideation with LLMs',
        paragraphs: [
            "Current prompting techniques fall short when it comes to meaningfully refining research ideas to better reflect social values. For example, if you ask an LLM to revise an NLP research idea to incorporate equity, it tends to make superficial additions, like suggesting low-resource language benchmarks or noting computational cost, without fundamentally rethinking the idea's methodology or core techniques.",
            "The goal of this work is to develop a new architectural framework, or adapt an existing one, that allows LLMs to weave value alignment more deeply into the research ideation process. Rather than treating values as an afterthought or a checklist item, the framework would enable the model to structurally reshape an idea from the inside out: reconsidering assumptions, reframing objectives, and rethinking methods in light of the target value.",
        ],
    },
    {
        title: 'Adaptive story-telling powered by generative UI',
        paragraphs: [
            "Dynamic UI helps tailor user reading experience via multimodal media, such as audio, video, and graphs. For example, when reading Harry Potter, dynamic UI can directly provide a storyline for any character growth and restructure the chapter or story from that perspective.",
            "In this study, I want to design a dynamic storytelling interface for a personalized reading experience. The user can specify which angles they want to read the story, then based on the original book content, AI drafts a story with multimodal support and dynamic UI to provide a vivid reading experience.",
        ],
    },
];

// Editor (TipTap HTML): title as <h1>, each paragraph as <p>.
export const exampleToHtml = (e: ExampleIdea) =>
    `<h1>${e.title}</h1>` + e.paragraphs.map((p) => `<p>${p}</p>`).join('');

// Chat: a user message renders as raw plain text (no markdown), so keep it plain —
// title on its own line, then blank-line-separated paragraphs.
export const exampleToPlainText = (e: ExampleIdea) =>
    `${e.title}\n\n` + e.paragraphs.join('\n\n');
