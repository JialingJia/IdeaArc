import React from 'react';
import { useUiStore } from './store/useUiStore';

import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { KnowledgeGraphExplorer } from './components/canvas_board/KnowledgeGraphExplorer';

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
import { AnnotationSidebar } from './components/AnnotationSidebar';
import { BaselineChat } from './components/BaselineChat';
import { ReferencesPanel } from './components/ReferencesPanel';
import { useEditorStore } from './store/useEditorStore';

function EditorWorkspace() {
    const activeTabId = useEditorStore(state => state.activeTabId);
    return (
        <div className="app-container">
            <DocumentEditor />
            <AnnotationSidebar activeTabId={activeTabId} />
        </div>
    );
}

function BaselineWorkspace() {
    // Editor-less: the chat is now the sole surface and hosts every scaffold as a
    // "skill" armed on the input (see BaselineChat). No DocumentEditor here.
    return (
        <div className="app-container app-container--chat-only">
            <BaselineChat />
        </div>
    );
}

// The floating References panel belongs to the editor-based scaffold surface;
// the editor-less chat baseline doesn't use it.
function RouteAwareReferences() {
    const { pathname } = useLocation();
    if (pathname.startsWith('/chat')) return null;
    return <ReferencesPanel />;
}

export default function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route path="/" element={<Navigate to="/scaffold" replace />} />
                <Route path="/scaffold" element={<EditorWorkspace />} />
                <Route path="/chat" element={<BaselineWorkspace />} />
                <Route path="/graph" element={<KnowledgeGraphExplorer />} />
            </Routes>
            <GlobalGraphDeltaToast />
            <RouteAwareReferences />
        </BrowserRouter>
    );
}
