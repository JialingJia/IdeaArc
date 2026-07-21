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

// The editor surface. In the scaffold condition it carries the full annotation
// machinery + Configure sidebar; in the plain (baseline) condition `isBaseline`
// strips every scaffold affordance, leaving a pure rich-text editor with no AI,
// and the sidebar is not mounted (nothing to configure).
function EditorWorkspace({ isBaseline = false }: { isBaseline?: boolean }) {
    const activeTabId = useEditorStore(state => state.activeTabId);
    return (
        <div className="app-container">
            <DocumentEditor isBaseline={isBaseline} />
            {!isBaseline && <AnnotationSidebar activeTabId={activeTabId} />}
        </div>
    );
}

// The chat surface. Scaffold condition hosts every scaffold as a "skill" armed on
// the input; plain condition (`isBaseline`) hides all scaffold UI and leaves a
// plain AI chat (baseline_chat). See BaselineChat.
function ChatWorkspace({ isBaseline = false }: { isBaseline?: boolean }) {
    return (
        <div className="app-container app-container--chat-only">
            <BaselineChat isBaseline={isBaseline} />
        </div>
    );
}

// The floating References panel belongs to both editor conditions: the scaffold
// editor cites papers directly, and the plain editor can receive inline
// citations applied from the chat. Neither chat surface uses it.
function RouteAwareReferences() {
    const { pathname } = useLocation();
    if (pathname.startsWith('/editor/')) return <ReferencesPanel />;
    return null;
}

export default function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route path="/" element={<Navigate to="/editor/scaffold" replace />} />
                {/* 2×2 study conditions: {editor, chat} × {scaffold, plain}. */}
                <Route path="/editor/scaffold" element={<EditorWorkspace />} />
                <Route path="/editor/plain" element={<EditorWorkspace isBaseline />} />
                <Route path="/chat/scaffold" element={<ChatWorkspace />} />
                <Route path="/chat/plain" element={<ChatWorkspace isBaseline />} />
                <Route path="/graph" element={<KnowledgeGraphExplorer />} />
            </Routes>
            <GlobalGraphDeltaToast />
            <RouteAwareReferences />
        </BrowserRouter>
    );
}
