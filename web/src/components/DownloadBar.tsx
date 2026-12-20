import { useState, type FormEvent } from "react";
import { IconDownload } from "./Icons";
import { plural, pluralWord } from "../lib/plural";

/** ZIP já gerado no servidor, disponível para baixar de novo sem refazer o download das músicas. */
export type ReadyZip = { url: string; count: number };

type Props = {
    selectedCount: number;
    /** Nome sugerido (título da playlist, quando o servidor envia). */
    defaultZipName?: string;
    /** Quando definido, o download fica bloqueado e a mensagem aparece no botão. */
    waitingMessage?: string;
    readyZip?: ReadyZip;
    onRedownload?: () => void;
    onDownload: (zipName: string | undefined) => void;
};

const faixas = (n: number) => plural(n, "faixa", "faixas");

export function DownloadBar({
    selectedCount,
    defaultZipName = "playlist",
    waitingMessage,
    readyZip,
    onRedownload,
    onDownload,
}: Props) {
    const [zipName, setZipName] = useState("");

    if (selectedCount === 0) {
        if (!readyZip) return null;
        return (
            <div className="dock" role="region" aria-label="ZIP pronto">
                <span className="dock-count">
                    <strong>ZIP pronto</strong> · {faixas(readyZip.count)}
                </span>
                <span className="dock-hint">Fechou a janela de salvar? Baixe de novo sem esperar.</span>
                <button type="button" className="btn btn-primary" onClick={onRedownload}>
                    <IconDownload />
                    Baixar ZIP
                </button>
            </div>
        );
    }

    const blocked = Boolean(waitingMessage);
    const submit = (e: FormEvent) => {
        e.preventDefault();
        // Campo vazio: usa o nome sugerido (título da playlist), se houver um além do genérico.
        const name = zipName.trim() || (defaultZipName !== "playlist" ? defaultZipName : "");
        if (!blocked) onDownload(name || undefined);
    };

    return (
        <form className="dock" onSubmit={submit} aria-label="Download">
            <span className="dock-count">
                <strong>{selectedCount.toLocaleString("pt-BR")}</strong> {pluralWord(selectedCount, { one: "selecionada", other: "selecionadas" })}
            </span>
            <label className="dock-zip">
                <input
                    type="text"
                    value={zipName}
                    onChange={(e) => setZipName(e.target.value)}
                    placeholder={defaultZipName}
                    aria-label="Nome do arquivo ZIP"
                    maxLength={100}
                />
                <span className="suffix">.zip</span>
            </label>
            {readyZip && (
                <button
                    type="button"
                    className="btn btn-ghost"
                    title={`Baixar de novo o ZIP anterior (${faixas(readyZip.count)}). Um novo download o substitui.`}
                    onClick={onRedownload}
                >
                    ZIP anterior
                </button>
            )}
            <button type="submit" className="btn btn-primary" disabled={blocked}>
                {waitingMessage ? (
                    <>
                        <span className="spinner" aria-hidden />
                        {waitingMessage}
                    </>
                ) : (
                    <>
                        <IconDownload />
                        Baixar
                    </>
                )}
            </button>
        </form>
    );
}
