import { useState } from 'react';
import { useStore } from '../../store/useStore';
import { useReactFlow } from '@xyflow/react';
import { Clock, ChevronRight, Bot, User } from 'lucide-react';

export function HistoryTracker() {
    const [isOpen, setIsOpen] = useState(false);
    const history = useStore(state => state.history);
    const { setCenter } = useReactFlow();
    const nodes = useStore(state => state.nodes);

    const handleLogClick = (nodeId: string) => {
        const node = nodes.find(n => n.id === nodeId);
        if (node) {
            setCenter(node.position.x + 125, node.position.y + 50, { zoom: 1.2, duration: 800 });
        }
    };

    return (
        <div className={`history-tracker ${isOpen ? 'open' : 'closed'}`}>
            <div className="tracker-header" onClick={() => setIsOpen(!isOpen)}>
                <Clock size={16} />
                <span className="tracker-title">History & Operations</span>
                <div className="tracker-count">{history.length}</div>
                <ChevronRight size={16} className={`chevron ${isOpen ? 'rotated' : ''}`} />
            </div>

            {isOpen && (
                <div className="tracker-body">
                    {history.length === 0 ? (
                        <div className="empty-history">No operations yet.</div>
                    ) : (
                        <ul className="history-list">
                            {history.map(log => (
                                <li key={log.id} className="history-item" onClick={() => handleLogClick(log.nodeId)}>
                                    <div className="log-type">{log.type === 'ai' ? <><Bot size={14} /> AI</> : <><User size={14} /> Manual</>}</div>
                                    <div className="log-action">{log.action}</div>
                                    <div className="log-time">{new Date(log.timestamp).toLocaleTimeString()}</div>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
}
