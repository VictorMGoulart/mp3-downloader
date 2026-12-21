import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import { fetchMetadata } from "../api";
import type { TracksAction, TracksState } from "../lib/tracksReducer";

/** Faixas por pedido e pedidos ao mesmo tempo: lotes pequenos, para não gastar proxy com o que for desmarcado. */
export const LOOKUP_BATCH = 20;
export const LOOKUP_PARALLEL = 2;
/** Espera a seleção assentar antes de pedir (marcar/desmarcar várias seguidas). */
export const LOOKUP_DELAY_MS = 500;

type Batch = { ids: string[]; controller: AbortController };

/**
 * Busca detalhada só das faixas selecionadas que ainda têm dados faltando ("basic"), na ordem da lista.
 * Um pedido cujas faixas restantes foram todas desmarcadas é cancelado.
 * Retorna a função que cancela tudo (ao trocar de playlist).
 */
export function useMetadataLookup(state: TracksState, dispatch: Dispatch<TracksAction>): () => void {
    const stateRef = useRef(state);
    stateRef.current = state;
    const batches = useRef(new Set<Batch>());
    /** Muda quando um pedido termina, para o efeito abaixo pedir o próximo lote. */
    const [ended, setEnded] = useState(0);
    const lastEnded = useRef(0);

    const pump = useCallback(() => {
        const { videos, selected } = stateRef.current;
        // O estado só reflete "lookupStarted" no próximo render: o que está em voo é conferido aqui.
        const inFlight = new Set([...batches.current].flatMap((b) => b.ids));
        const wanted = videos
            .filter((v) => v.metadataSource === "basic" && selected.has(v.id) && !inFlight.has(v.id))
            .map((v) => v.id);

        while (wanted.length && batches.current.size < LOOKUP_PARALLEL) {
            const batch: Batch = { ids: wanted.splice(0, LOOKUP_BATCH), controller: new AbortController() };
            const { signal } = batch.controller;
            batches.current.add(batch);
            dispatch({ type: "lookupStarted", ids: batch.ids });
            void fetchMetadata(
                batch.ids,
                (id, video) => {
                    if (!signal.aborted) dispatch({ type: "trackResolved", id, video });
                },
                signal
            )
                // Falhou (rede, limite): as faixas ficam com os dados da listagem e o download é liberado.
                .catch(() => {})
                .then(() => {
                    batches.current.delete(batch);
                    setEnded((n) => n + 1);
                    dispatch({ type: "lookupEnded", ids: batch.ids, interrupted: signal.aborted });
                });
        }
    }, [dispatch]);

    const { videos, selected } = state;
    useEffect(() => {
        const pending = new Set(videos.filter((v) => v.metadataSource === "pending").map((v) => v.id));
        for (const { ids, controller } of batches.current) {
            const left = ids.filter((id) => pending.has(id));
            if (left.length && !left.some((id) => selected.has(id))) controller.abort();
        }
        // Terminou um pedido: o próximo sai na hora. Mudou a seleção ou a lista: espera assentar.
        const next = lastEnded.current !== ended;
        lastEnded.current = ended;
        const timer = setTimeout(pump, next ? 0 : LOOKUP_DELAY_MS);
        return () => clearTimeout(timer);
    }, [videos, selected, pump, ended]);

    const cancelAll = useCallback(() => {
        for (const { controller } of batches.current) controller.abort();
        batches.current.clear();
    }, []);
    useEffect(() => cancelAll, [cancelAll]);
    return cancelAll;
}
