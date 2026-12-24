import React from 'react';
import { useUiStore } from './store/useUiStore';

import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { KnowledgeGraphExplorer } from './components/canvas_board/KnowledgeGraphExplorer';
import { TutorialView } from './components/TutorialView';

// Global helper to show short-lived graphDelta notification
function GlobalGraphDeltaToast() {
    const graphDelta = useUiStore(state => state.graphDelta);
    const setGraphDelta = useUiStore(state => state.setGraphDelta);

    React.useEffect(() => {
        if (!graphDelta) return;
        const t = setTimeout(() => setGraphDelta(null), 4000);
        return () => clearTimeout(t);
    }, [graphDelta, setGraphDelta]);

    if (!graphDelta) return null;

    const parts: string[] = [];
    if (graphDelta.addedPapers > 0) parts.push(`${graphDelta.addedPapers} paper${graphDelta.addedPapers > 1 ? 's' : ''}`);
    if (graphDelta.addedConcepts > 0) parts.push(`${graphDelta.addedConcepts} concept${graphDelta.addedConcepts > 1 ? 's' : ''}`);

    if (parts.length === 0) return null;

    return (
        <div className="graph-delta-toast">
            📚 {parts.join(' · ')} added to knowledge base
        </div>
    );
}

import { DocumentEditor } from './components/DocumentEditor';
import { BaselineChat } from './components/BaselineChat';
import { ReferencesPanel } from './components/ReferencesPanel';

// The editor surface. With the scaffolding skills on, "/" on an empty line opens the
// same scaffold composer the chat uses; off, it is a plain writing surface.
function EditorWorkspace() {
    return (
        <div className="app-container">
            <DocumentEditor />
        </div>
    );
}

// The chat surface. The switch in its header turns the scaffolding skills on
// (every scaffold as a "/" skill) or off (a plain AI chat). See BaselineChat.
function ChatWorkspace() {
    return (
        <div className="app-container app-container--chat-only">
            <BaselineChat />
        </div>
    );
}

// Old per-condition links (/chat/plain, /editor/scaffold, ...) still work: set the
// switch to the condition the link names, then land on the unified URL.
function LegacyConditionRedirect({ to, scaffolds }: { to: string; scaffolds: boolean }) {
    const navigate = useNavigate();
    const setScaffoldsEnabled = useUiStore(state => state.setScaffoldsEnabled);
    React.useEffect(() => {
        setScaffoldsEnabled(scaffolds);
        navigate(to, { replace: true });
    }, [to, scaffolds, navigate, setScaffoldsEnabled]);
    return null;
}

// A standalone, directly-linkable tutorial page (/tutorial). Unlike the in-workspace
// tutorial (a chat toggle / editor tab), this stands on its own so it can be shared
// as a landing page. Its single call-to-action drops the reader into the chat surface.
function TutorialWorkspace() {
    const navigate = useNavigate();
    const setScaffoldsEnabled = useUiStore(state => state.setScaffoldsEnabled);
    // The tutorial teaches the scaffolding moves, so open the chat with them on.
    const getStarted = () => { setScaffoldsEnabled(true); navigate('/chat'); };
    return (
        <div className="app-container">
            <TutorialView variant="chat" onGetStarted={getStarted} />
        </div>
    );
}

// The floating References panel belongs to the editor, which can receive
// inline citations applied from the chat. The chat surface does not use it.
function RouteAwareReferences() {
    const { pathname } = useLocation();
    if (pathname.startsWith('/editor')) return <ReferencesPanel />;
    return null;
}

export default function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route path="/" element={<Navigate to="/chat" replace />} />
                <Route path="/chat" element={<ChatWorkspace />} />
                <Route path="/editor" element={<EditorWorkspace />} />
                <Route path="/chat/scaffold" element={<LegacyConditionRedirect to="/chat" scaffolds />} />
                <Route path="/chat/plain" element={<LegacyConditionRedirect to="/chat" scaffolds={false} />} />
                <Route path="/editor/scaffold" element={<LegacyConditionRedirect to="/editor" scaffolds />} />
                <Route path="/editor/plain" element={<LegacyConditionRedirect to="/editor" scaffolds={false} />} />
                <Route path="/tutorial" element={<TutorialWorkspace />} />
                <Route path="/graph" element={<KnowledgeGraphExplorer />} />
            </Routes>
            <GlobalGraphDeltaToast />
            <RouteAwareReferences />
        </BrowserRouter>
    );
}
