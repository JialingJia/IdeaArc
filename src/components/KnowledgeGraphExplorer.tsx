import { useEffect, useRef, useState } from 'react';
import * as d3 from 'd3';
import { Share2, BookOpen, X, ExternalLink, Zap } from 'lucide-react';

interface GraphNode extends d3.SimulationNodeDatum {
    id: string;
    type: 'IdeaNode' | 'Paper' | 'Concept';
    title?: string;
    description?: string;
    label?: string;
    abstract?: string;
    venue?: string;
    url?: string;
    authors?: string[];
    year?: number;
    x?: number;
    y?: number;
    vx?: number;
    vy?: number;
    fx?: number | null;
    fy?: number | null;
}

interface GraphEdge extends d3.SimulationLinkDatum<GraphNode> {
    source: string | GraphNode;
    target: string | GraphNode;
    type: string;
}

export function KnowledgeGraphExplorer() {
    const svgRef = useRef<SVGSVGElement>(null);
    const gRef = useRef<SVGGElement>(null);
    const simulationRef = useRef<d3.Simulation<GraphNode, GraphEdge> | null>(null);

    // Persistent data state
    const [nodes, setNodes] = useState<GraphNode[]>([]);
    const [edges, setEdges] = useState<GraphEdge[]>([]);

    const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
    const [hoveredNode, setHoveredNode] = useState<GraphNode | null>(null);

    const fetchGraph = async () => {
        try {
            const response = await fetch('http://localhost:5001/api/graph/detail');
            const data = await response.json();

            const nodesArray = Object.entries(data.nodes).map(([id, attrs]: [string, any]) => ({
                ...(attrs as any),
                id
            }));

            setNodes(prevNodes => {
                const nodeMap = new Map(prevNodes.map(n => [n.id, n]));
                return nodesArray.map(node => {
                    const existing = nodeMap.get(node.id);
                    return {
                        ...node,
                        x: existing?.x,
                        y: existing?.y,
                        vx: existing?.vx,
                        vy: existing?.vy,
                        fx: existing?.fx,
                        fy: existing?.fy
                    };
                });
            });

            const nodeIds = new Set(nodesArray.map(n => n.id));
            const validEdges = data.edges.filter((e: any) => {
                const s = typeof e.source === 'string' ? e.source : e.source.id;
                const t = typeof e.target === 'string' ? e.target : e.target.id;
                return nodeIds.has(s) && nodeIds.has(t);
            });

            setEdges(validEdges.map((e: any) => ({
                source: e.source,
                target: e.target,
                type: e.type
            })));
        } catch (error) {
            console.error('Error fetching graph:', error);
        }
    };

    // Initial setup and reactive updates
    useEffect(() => {
        fetchGraph(); // Initial load

        const eventSource = new EventSource('http://localhost:5001/api/graph/events');

        eventSource.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                // Trigger refresh on actual data changes (node/edge added)
                if (data.event === 'node_added' || data.event === 'edge_added') {
                    console.log('Graph update received:', data.event);
                    fetchGraph();
                }
            } catch (err) {
                // Ignore heartbeats or malformed JSON
            }
        };

        eventSource.onerror = (err) => {
            console.error('SSE connection error:', err);
            // DO NOT close the EventSource here! The browser will automatically attempt to reconnect.
        };

        // Polling interval for live updates (e.g. node edits from canvas)
        const fetchInterval = setInterval(() => {
            fetchGraph();
        }, 5000);

        return () => {
            eventSource.close();
            clearInterval(fetchInterval);
        };
    }, []);

    // Initialize simulation once
    useEffect(() => {
        if (!svgRef.current) return;

        const width = window.innerWidth;
        const height = window.innerHeight;

        const svg = d3.select(svgRef.current)
            .attr('viewBox', [0, 0, width, height]);

        const g = d3.select(gRef.current);

        svg.call(d3.zoom<SVGSVGElement, unknown>()
            .extent([[0, 0], [width, height]])
            .scaleExtent([0.1, 4])
            .on('zoom', (event) => {
                g.attr('transform', event.transform);
            }));

        const simulation = d3.forceSimulation<GraphNode>()
            .force('link', d3.forceLink<GraphNode, GraphEdge>().id(d => d.id).distance(150))
            .force('charge', d3.forceManyBody().strength(-400))
            .force('center', d3.forceCenter(width / 2, height / 2))
            .force('collision', d3.forceCollide().radius(60));

        simulationRef.current = simulation;

        return () => {
            simulation.stop();
        };
    }, []);

    // Update simulation when data changes
    useEffect(() => {
        const simulation = simulationRef.current;
        if (!simulation || nodes.length === 0) return;

        simulation.nodes(nodes);
        (simulation.force('link') as d3.ForceLink<GraphNode, GraphEdge>).links(edges);

        // Nudge simulation to accommodate new nodes
        simulation.alpha(0.3).restart();

        const g = d3.select(gRef.current);

        // LINKS
        const link = g.select('.links-group')
            .selectAll<SVGLineElement, GraphEdge>('line')
            .data(edges, (d: any) => `${d.source.id || d.source}-${d.target.id || d.target}`)
            .join(
                enter => enter.append('line')
                    .attr('stroke', '#e2e8f0')
                    .attr('stroke-opacity', 0.6)
                    .attr('stroke-width', 2)
                    .attr('marker-end', 'url(#arrowhead)'),
                update => update,
                exit => exit.remove()
            );

        // NODES
        const node = g.select('.nodes-group')
            .selectAll<SVGGElement, GraphNode>('g.node')
            .data(nodes, d => d.id)
            .join(
                enter => {
                    const nodeEnter = enter.append('g')
                        .attr('class', 'node')
                        .attr('cursor', 'pointer')
                        .on('click', (_event, d) => setSelectedNode(d))
                        .on('mouseenter', (_event, d) => setHoveredNode(d))
                        .on('mouseleave', () => setHoveredNode(null))
                        .call(d3.drag<any, GraphNode>()
                            .on('start', (event, d) => {
                                if (!event.active) simulation.alphaTarget(0.3).restart();
                                d.fx = d.x;
                                d.fy = d.y;
                            })
                            .on('drag', (event, d) => {
                                d.fx = event.x;
                                d.fy = event.y;
                            })
                            .on('end', (event, d) => {
                                if (!event.active) simulation.alphaTarget(0);
                                d.fx = null;
                                d.fy = null;
                            }));

                    nodeEnter.append('circle')
                        .attr('r', d => d.type === 'IdeaNode' ? 15 : d.type === 'Paper' ? 12 : 8)
                        .attr('fill', d => {
                            if (d.type === 'IdeaNode') return '#3b82f6';
                            if (d.type === 'Paper') return '#8b5cf6';
                            return '#10b981';
                        })
                        .attr('stroke', '#fff')
                        .attr('stroke-width', 3)
                        .style('filter', d => d.type === 'IdeaNode' ? 'drop-shadow(0 0 6px rgba(59, 130, 246, 0.4))' : 'none');

                    nodeEnter.append('text')
                        .attr('dy', 30)
                        .attr('text-anchor', 'middle')
                        .attr('font-size', '11px')
                        .attr('font-weight', '600')
                        .attr('fill', '#1e293b')
                        .text(d => {
                            let label = d.type === 'IdeaNode' ? d.title : d.type === 'Paper' ? d.title : d.label;
                            if (!label && d.type === 'IdeaNode') label = 'Untitled Idea';
                            if (!label) return '';
                            return label.length > 25 ? label.substring(0, 22) + '...' : label;
                        });

                    return nodeEnter;
                },
                update => update,
                exit => exit.remove()
            );

        simulation.on('tick', () => {
            link
                .attr('x1', d => (d.source as any).x)
                .attr('y1', d => (d.source as any).y)
                .attr('x2', d => (d.target as any).x)
                .attr('y2', d => (d.target as any).y);

            node.attr('transform', d => `translate(${d.x},${d.y})`);
        });

    }, [nodes, edges]);

    const displayNode = selectedNode || hoveredNode;

    return (
        <div className="graph-explorer-container">
            <svg ref={svgRef} className="graph-svg">
                <defs>
                    <marker
                        id="arrowhead"
                        viewBox="0 -5 10 10"
                        refX={25}
                        refY={0}
                        orient="auto"
                        markerWidth={6}
                        markerHeight={6}
                    >
                        <path d="M 0,-5 L 10 ,0 L 0,5" fill="#cbd5e1" />
                    </marker>
                </defs>
                <g ref={gRef}>
                    <g className="links-group" />
                    <g className="nodes-group" />
                </g>
            </svg>

            <div className="graph-stats-overlay">
                <div className="legend-item">
                    <span className="dot idea-dot"></span> <span>Ideas</span>
                </div>
                <div className="legend-item">
                    <span className="dot paper-dot"></span> <span>Literature</span>
                </div>
                <div className="legend-item">
                    <span className="dot concept-dot"></span> <span>Concepts</span>
                </div>
                <div className="stats-divider"></div>
                <div className="stat-row">
                    <Share2 size={12} /> {nodes.length} nodes
                </div>
                <div className="stat-row">
                    <Zap size={12} /> {edges.length} connections
                </div>
            </div>

            {displayNode && (
                <div className={`detail-panel ${selectedNode ? 'fixed' : 'floating'}`}>
                    <div className="panel-header">
                        <div className="type-badge">
                            {displayNode.type}
                        </div>
                        {selectedNode && (
                            <button className="close-panel" onClick={() => setSelectedNode(null)}>
                                <X size={16} />
                            </button>
                        )}
                    </div>

                    <div className="panel-content">
                        <h2>{displayNode.title || displayNode.label || 'Untitled Idea'}</h2>

                        {displayNode.venue && (
                            <div className="venue-tag">
                                <BookOpen size={12} /> {displayNode.venue}
                                {displayNode.year && ` · ${displayNode.year}`}
                            </div>
                        )}

                        <div
                            className="panel-description tiptap-render"
                            style={{ maxHeight: '400px', overflowY: 'auto', marginTop: '12px' }}
                        >
                            {displayNode.type === 'IdeaNode' ? (
                                <div dangerouslySetInnerHTML={{ __html: displayNode.description || '<p><em>No description provided.</em></p>' }} />
                            ) : (
                                displayNode.abstract || displayNode.description || "No description available."
                            )}
                        </div>

                        {displayNode.url && (
                            <a
                                href={displayNode.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="source-link"
                            >
                                <ExternalLink size={14} /> View Original Source
                            </a>
                        )}
                    </div>
                </div>
            )}

            <style>{`
                .graph-explorer-container {
                    width: 100vw;
                    height: 100vh;
                    background: #fdfdfd;
                    overflow: hidden;
                    position: relative;
                }
                .graph-svg {
                    width: 100%;
                    height: 100%;
                }
                .graph-stats-overlay {
                    position: absolute;
                    top: 100px;
                    left: 24px;
                    background: rgba(255, 255, 255, 0.9);
                    backdrop-filter: blur(8px);
                    border: 1px solid #e2e8f0;
                    border-radius: 12px;
                    padding: 16px;
                    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05);
                    display: flex;
                    flex-direction: column;
                    gap: 10px;
                    z-index: 10;
                }
                .legend-item {
                    display: flex;
                    align-items: center;
                    gap: 10px;
                    font-size: 13px;
                    font-weight: 600;
                    color: #475569;
                }
                .dot {
                    width: 10px;
                    height: 10px;
                    border-radius: 50%;
                }
                .idea-dot { background: #3b82f6; }
                .paper-dot { background: #8b5cf6; }
                .concept-dot { background: #10b981; }
                
                .stats-divider {
                    height: 1px;
                    background: #e2e8f0;
                    margin: 6px 0;
                }
                .stat-row {
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    font-size: 12px;
                    color: #94a3b8;
                    font-weight: 700;
                    text-transform: uppercase;
                }

                .detail-panel {
                    position: absolute;
                    background: white;
                    border: 1px solid #e2e8f0;
                    border-radius: 20px;
                    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.15);
                    width: 400px;
                    max-height: 60vh;
                    display: flex;
                    flex-direction: column;
                    overflow: hidden;
                    z-index: 100;
                    transition: all 0.3s ease;
                }
                .detail-panel.floating {
                    bottom: 30px;
                    right: 30px;
                    pointer-events: none;
                    opacity: 0.9;
                }
                .detail-panel.fixed {
                    bottom: 30px;
                    right: 30px;
                }
                .panel-header {
                    padding: 16px 20px;
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    background: #f8fafc;
                    border-bottom: 1px solid #e2e8f0;
                }
                .type-badge {
                    font-size: 11px;
                    font-weight: 800;
                    text-transform: uppercase;
                    padding: 4px 8px;
                    background: #e2e8f0;
                    border-radius: 6px;
                    color: #475569;
                }
                .close-panel {
                    background: none;
                    border: none;
                    cursor: pointer;
                    color: #94a3b8;
                    padding: 4px;
                    border-radius: 6px;
                }
                .close-panel:hover {
                    background: #e2e8f0;
                    color: #1e293b;
                }
                .panel-content {
                    padding: 24px;
                    overflow-y: auto;
                }
                .panel-content h2 {
                    margin: 0 0 16px 0;
                    font-size: 20px;
                    line-height: 1.4;
                    color: #0f172a;
                    font-weight: 700;
                }
                .venue-tag {
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    font-size: 13px;
                    color: #8b5cf6;
                    font-weight: 700;
                    margin-bottom: 20px;
                }
                .panel-description {
                    font-size: 14px;
                    color: #475569;
                    line-height: 1.7;
                    margin-bottom: 24px;
                }
                .source-link {
                    display: inline-flex;
                    align-items: center;
                    gap: 8px;
                    padding: 12px 20px;
                    background: #f1f5f9;
                    border-radius: 10px;
                    font-size: 13px;
                    font-weight: 700;
                    color: #0f172a;
                    text-decoration: none;
                    transition: all 0.2s;
                }
                .source-link:hover {
                    background: #e2e8f0;
                    transform: translateY(-1px);
                }
            `}</style>
        </div>
    );
}
