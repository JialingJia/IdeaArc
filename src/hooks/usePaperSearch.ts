import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../services/api';

/** Papers requested per page; the backend pages both sources in steps of this. */
const PAGE_SIZE = 10;
/** Load more when the list is scrolled within this many px of its bottom. */
const NEAR_BOTTOM_PX = 60;
/** Pages fetched in a row when they add nothing new, before giving up. */
const MAX_EMPTY_PAGES = 3;

type SortBy = 'relevance' | 'citations';

const titleKey = (p: any) => (p?.title || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Paper search with scroll pagination, shared by the Elaborate config card and
 * the slash composer.
 *
 * - The query and sort are frozen at search time, so changing the sort box
 *   doesn't mix two orderings into one list.
 * - The server's `hasMore` decides whether another page exists. A page can be
 *   short (filtered, deduplicated) without being the last one.
 * - Pages that add nothing new are skipped, and the list keeps loading until it
 *   is tall enough to scroll, so scroll-to-load can't get stuck.
 * - A newer search discards responses from an older one.
 */
export function usePaperSearch(excludeIds: string[]) {
    const [results, setResults] = useState<any[]>([]);
    const [isSearching, setIsSearching] = useState(false);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(false);

    const listRef = useRef<HTMLDivElement | null>(null);
    const queryRef = useRef('');
    const sortRef = useRef<SortBy>('relevance');
    const nextOffsetRef = useRef(0);
    const generationRef = useRef(0);
    const busyRef = useRef(false);
    const hasMoreRef = useRef(false);
    const resultsRef = useRef<any[]>([]);
    const excludeRef = useRef<string[]>(excludeIds);
    excludeRef.current = excludeIds;

    const setHasMoreBoth = (v: boolean) => { hasMoreRef.current = v; setHasMore(v); };
    const setResultsBoth = (v: any[]) => { resultsRef.current = v; setResults(v); };

    const fetchPage = async (offset: number) => {
        const res = await apiFetch('/api/academic-search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: queryRef.current, offset, limit: PAGE_SIZE, sort_by: sortRef.current }),
        });
        const data = await res.json();
        const pageResults = (data.results || []) as any[];
        // Older backends send no hasMore; fall back to "this page had results".
        const more = typeof data.hasMore === 'boolean' ? data.hasMore : pageResults.length > 0;
        return { pageResults, more };
    };

    /** Results on this page that aren't attached or already listed (by id or title). */
    const freshOnly = (pageResults: any[], listed: any[]) => {
        const exclude = new Set(excludeRef.current);
        const ids = new Set(listed.map(p => p.id));
        const titles = new Set(listed.map(titleKey));
        const out: any[] = [];
        for (const r of pageResults) {
            const t = titleKey(r);
            if (exclude.has(r.id) || ids.has(r.id) || (t && titles.has(t))) continue;
            ids.add(r.id); if (t) titles.add(t);
            out.push(r);
        }
        return out;
    };

    /** Fetch following pages until one adds something, or there are no more. */
    const loadMore = useCallback(async () => {
        if (busyRef.current || !hasMoreRef.current || !queryRef.current) return;
        const gen = generationRef.current;
        busyRef.current = true;
        setIsLoadingMore(true);
        try {
            for (let empty = 0; empty < MAX_EMPTY_PAGES && hasMoreRef.current; empty++) {
                const { pageResults, more } = await fetchPage(nextOffsetRef.current);
                if (gen !== generationRef.current) return; // a newer search took over
                nextOffsetRef.current += PAGE_SIZE;
                setHasMoreBoth(more);
                const fresh = freshOnly(pageResults, resultsRef.current);
                if (fresh.length) { setResultsBoth([...resultsRef.current, ...fresh]); break; }
            }
        } catch (e) {
            console.error('Loading more papers failed:', e);
        } finally {
            if (gen === generationRef.current) { busyRef.current = false; setIsLoadingMore(false); }
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /** Start a new search. Resolves with how many results the first page returned. */
    const search = async (query: string, sortBy: SortBy = 'relevance'): Promise<number | null> => {
        const q = query.trim();
        if (!q) return null;
        const gen = ++generationRef.current;
        queryRef.current = q;
        sortRef.current = sortBy;
        nextOffsetRef.current = 0;
        busyRef.current = true;
        setIsLoadingMore(false);
        setHasMoreBoth(false);
        setIsSearching(true);
        try {
            const { pageResults, more } = await fetchPage(0);
            if (gen !== generationRef.current) return null;
            nextOffsetRef.current = PAGE_SIZE;
            setResultsBoth(freshOnly(pageResults, []));
            setHasMoreBoth(more);
            listRef.current?.scrollTo?.({ top: 0 });
            return pageResults.length;
        } catch (e) {
            console.error('Paper search failed:', e);
            return null;
        } finally {
            if (gen === generationRef.current) { busyRef.current = false; setIsSearching(false); }
        }
    };

    const reset = () => {
        generationRef.current++;
        queryRef.current = '';
        nextOffsetRef.current = 0;
        busyRef.current = false;
        setResultsBoth([]);
        setHasMoreBoth(false);
        setIsSearching(false);
        setIsLoadingMore(false);
    };

    const removeResult = (id: string) => setResultsBoth(resultsRef.current.filter(r => r.id !== id));

    const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
        const el = e.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX) loadMore();
    };

    // If the list can't scroll yet (few results, or papers removed by attaching),
    // a scroll event will never fire: keep filling it while more pages exist.
    useEffect(() => {
        const el = listRef.current;
        if (!el || isSearching || isLoadingMore || !hasMore) return;
        if (el.scrollHeight - el.clientHeight < NEAR_BOTTOM_PX) loadMore();
    }, [results, hasMore, isSearching, isLoadingMore, loadMore]);

    return {
        results, isSearching, isLoadingMore, hasMore,
        listRef, search, reset, removeResult, onScroll,
        activeQuery: () => queryRef.current,
    };
}
