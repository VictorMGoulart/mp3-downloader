import { useEffect, useState } from "react";

export function useMediaQuery(query: string): boolean {
    const get = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
    const [matches, setMatches] = useState(get);
    useEffect(() => {
        if (typeof window.matchMedia !== "function") return;
        const mql = window.matchMedia(query);
        const onChange = () => setMatches(mql.matches);
        onChange();
        mql.addEventListener?.("change", onChange);
        return () => mql.removeEventListener?.("change", onChange);
    }, [query]);
    return matches;
}

/** Telas de toque (sem hover): ações que dependem de passar o mouse precisam ficar visíveis. */
export const useIsTouch = () => useMediaQuery("(hover: none)");
