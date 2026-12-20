import { useRef, useState, type FormEvent } from "react";
import { EXAMPLE_URL, isYoutubeUrl } from "../lib/youtubeUrl";
import { UI_TEXT } from "../lib/errors";
import { IconClipboard } from "./Icons";

type Props = {
    compact: boolean;
    loading: boolean;
    onSubmit: (url: string) => void;
    /** Cancela a busca em andamento. */
    onCancel?: () => void;
    /** Avisos (ex.: sem permissão para colar). */
    onNotice?: (text: string, kind?: "error" | "info") => void;
};

const canReadClipboard = () => typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";

export function UrlBar({ compact, loading, onSubmit, onCancel, onNotice }: Props) {
    const [url, setUrl] = useState("");
    const [clipboard] = useState(canReadClipboard);
    const input = useRef<HTMLInputElement>(null);

    const submit = (e: FormEvent) => {
        e.preventDefault();
        const value = url.trim();
        if (value && !loading) onSubmit(value);
    };

    const paste = async () => {
        let text: string;
        try {
            text = (await navigator.clipboard.readText()).trim();
        } catch {
            onNotice?.(UI_TEXT.clipboardDenied, "error");
            return;
        }
        if (!text) return;
        setUrl(text);
        // Colou um link válido pelo botão: já busca, sem precisar de mais um clique.
        if (isYoutubeUrl(text)) {
            if (!loading) onSubmit(text);
        } else onNotice?.(UI_TEXT.clipboardEmpty, "info");
    };

    return (
        <form className={`urlbar ${compact ? "is-compact" : ""}`} onSubmit={submit} aria-label="Buscar playlist">
            {!compact && (
                <div className="urlbar-intro">
                    <h2 className="urlbar-title">Baixe uma playlist em MP3</h2>
                    <p>Cole um link do YouTube. Você revisa e edita as faixas antes de baixar.</p>
                </div>
            )}
            <div className="urlbar-field">
                <input
                    ref={input}
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://www.youtube.com/playlist?list=…"
                    aria-label="Link da playlist ou vídeo do YouTube"
                    aria-describedby={compact ? undefined : "urlbar-help"}
                    autoComplete="off"
                    autoFocus={!compact}
                    required
                />
                {clipboard && (
                    <button type="button" className="btn-icon" onClick={paste} title="Colar e buscar" aria-label="Colar">
                        <IconClipboard />
                    </button>
                )}
                <button type="submit" className="btn btn-primary" disabled={loading || !url.trim()} aria-busy={loading}>
                    {loading ? (
                        <>
                            <span className="spinner" aria-hidden />
                            <span className="sr-only">Buscando…</span>
                        </>
                    ) : (
                        "Buscar"
                    )}
                </button>
                {loading && onCancel && (
                    <button type="button" className="btn btn-ghost urlbar-cancel" onClick={onCancel}>
                        Cancelar
                    </button>
                )}
            </div>
            {!compact && (
                <div className="urlbar-help" id="urlbar-help">
                    <p>
                        Aceita <strong>playlists</strong>, <strong>vídeos</strong> e links do <strong>YouTube Music</strong>{" "}
                        (youtube.com, youtu.be, music.youtube.com).
                    </p>
                    <button
                        type="button"
                        className="link"
                        onClick={() => {
                            setUrl(EXAMPLE_URL);
                            input.current?.focus();
                        }}
                    >
                        Usar um exemplo
                    </button>
                </div>
            )}
        </form>
    );
}
