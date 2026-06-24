import React from 'react';
import { useUiStore } from './store/useUiStore';

import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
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
    return (
        <div className="app-container">
            <DocumentEditor isBaseline={true} />
            <BaselineChat />
            {/* GlobalModals left out intentionally since baseline has no popups, or you can include it if needed. We'll leave it out to be safe. */}
        </div>
    );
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
            <ReferencesPanel />
        </BrowserRouter>
    );
}
