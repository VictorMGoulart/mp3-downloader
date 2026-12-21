import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
    discardDownload,
    isZipAvailable,
    startDownload,
    streamPlaylist,
    subscribeProgress,
    triggerBrowserDownload,
} from "./api";
import { loadHistory, saveHistory } from "./lib/history";
import { canAlias, loadAliases, loadEdits, saveAliases, saveEdits } from "./lib/edits";
import { computeOverallPercent } from "./lib/progress";
import { filterTracks } from "./lib/filter";
import { plural, pluralWord } from "./lib/plural";
import { UI_TEXT, toUiError, uiErrorText } from "./lib/errors";
import { clearJob, loadJob, saveJob, type JobVideo } from "./lib/jobSession";
import { applyTheme, loadTheme, nextTheme, saveTheme, THEME_LABEL, type ThemePref } from "./lib/theme";
import { useIsTouch } from "./hooks/useMediaQuery";
import { useMetadataLookup } from "./hooks/useMetadataLookup";
import {
    BULK_FIELDS,
    hasSavedEdits,
    initTracksState,
    sameValueIds,
    snapshotTracks,
    rangeBetween,
    isDownloadedIn,
    needsLookup,
    similarIn,
    selectedVideos,
    tracksReducer,
    visibleTracks,
} from "./lib/tracksReducer";
import type { DownloadProgressEvent, EditableField, ViewFilter } from "./types";
import { DownloadBar, type ReadyZip } from "./components/DownloadBar";
import { HistoryDrawer } from "./components/HistoryDrawer";
import { IconClock, IconMonitor, IconMoon, IconSun } from "./components/Icons";
import {
    appendLog,
    describeJob,
    isJobRunning,
    jobLabel,
    ProgressPanel,
    type JobView,
    type LogLine,
} from "./components/ProgressPanel";
import { Toasts, type ToastAction, type ToastMsg } from "./components/Toast";
import { Toolbar } from "./components/Toolbar";
import { TrackRow } from "./components/TrackRow";
import { UrlBar } from "./components/UrlBar";

const now = () => new Date().toLocaleTimeString("pt-BR");
const line = (text: string, kind?: LogLine["kind"]): LogLine => ({ time: now(), text, kind });

export const APP_TITLE = "MP3 Downloader";
const HINT_KEY = "mp3dl_hint_seen_v1";
const NOTIFY_KEY = "mp3dl_notify";
/** Intervalo mínimo entre anúncios de progresso ao leitor de tela. */
const ANNOUNCE_EVERY_MS = 15_000;

const readFlag = (key: string) => {
    try {
        return localStorage.getItem(key) === "1";
    } catch {
        return false;
    }
};
const writeFlag = (key: string, on: boolean) => {
    try {
        if (on) localStorage.setItem(key, "1");
        else localStorage.removeItem(key);
    } catch {
        // ignora
    }
};
const notifySupported = () => typeof window !== "undefined" && "Notification" in window;

export function App() {
    const [state, dispatch] = useReducer(tracksReducer, undefined, () =>
        initTracksState(loadHistory(), loadEdits(), loadAliases())
    );
    const stateRef = useRef(state);
    stateRef.current = state;
    const touch = useIsTouch();
    const [loading, setLoading] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [playlistTitle, setPlaylistTitle] = useState<string | undefined>();
    const [historyOpen, setHistoryOpen] = useState(false);
    const [job, setJob] = useState<JobView | null>(null);
    const jobRef = useRef(job);
    jobRef.current = job;
    const [toasts, setToasts] = useState<ToastMsg[]>([]);
    const [failedIds, setFailedIds] = useState<string[]>([]);
    const [theme, setTheme] = useState<ThemePref>(loadTheme);
    const [notifyOn, setNotifyOn] = useState(() => notifySupported() && readFlag(NOTIFY_KEY));
    const notifyRef = useRef(notifyOn);
    notifyRef.current = notifyOn;
    const [hintSeen, setHintSeen] = useState(() => readFlag(HINT_KEY));
    const [announcement, setAnnouncement] = useState("");
    const unsubscribe = useRef<(() => void) | null>(null);
    const playlistAbort = useRef<AbortController | null>(null);
    /** Job do servidor cujo ZIP (pronto ou em produção) pertence a esta página. */
    const serverJobId = useRef<string | null>(null);
    /** Último pedido de download — para "Tentar de novo" e "Tentar de novo as que falharam". */
    const lastRequest = useRef<{ videos: JobVideo[]; zipName?: string } | null>(null);
    /** Incrementa a cada download iniciado/cancelado: respostas atrasadas de um pedido antigo são ignoradas. */
    const jobGeneration = useRef(0);
    const [readyZip, setReadyZip] = useState<ReadyZip | null>(null);
    const closeHistory = useCallback(() => setHistoryOpen(false), []);

    useEffect(() => {
        applyTheme(theme);
        saveTheme(theme);
    }, [theme]);

    /** Descarta o ZIP guardado no servidor (ao trocar de playlist, iniciar outro download ou sair). */
    const discardZip = useCallback((onUnload = false) => {
        if (serverJobId.current) discardDownload(serverJobId.current, onUnload);
        serverJobId.current = null;
        if (!onUnload) setReadyZip(null);
    }, []);

    /*
     * Sair da página:
     * - Download em andamento: o navegador pede confirmação (beforeunload). Se a pessoa sair mesmo assim,
     *   o job NÃO é cancelado: "pagehide" não distingue recarregar de fechar, e um F5 precisa poder retomar
     *   (o jobId fica na sessionStorage). Se a aba foi fechada de vez, o servidor termina o job e o expira
     *   sozinho (JOB_TTL) — custo pequeno para um app de poucos usuários, em troca de não perder um download
     *   longo por um recarregamento acidental.
     * - ZIP já pronto: ele já foi entregue ao navegador, então é descartado no servidor como antes.
     */
    useEffect(() => {
        const onBeforeUnload = (e: BeforeUnloadEvent) => {
            if (!isJobRunning(jobRef.current)) return;
            e.preventDefault();
            e.returnValue = "";
        };
        const onPageHide = (e: PageTransitionEvent) => {
            if (e.persisted) return; // foi para o bfcache: a página pode voltar intacta
            if (isJobRunning(jobRef.current)) return;
            discardZip(true);
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        window.addEventListener("pagehide", onPageHide);
        return () => {
            window.removeEventListener("beforeunload", onBeforeUnload);
            window.removeEventListener("pagehide", onPageHide);
        };
    }, [discardZip]);

    useEffect(() => saveHistory(state.history), [state.history]);
    useEffect(() => saveEdits(state.savedEdits), [state.savedEdits]);
    useEffect(() => saveAliases(state.aliases), [state.aliases]);
    useEffect(
        () => () => {
            unsubscribe.current?.();
            playlistAbort.current?.abort();
        },
        []
    );

    const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
    /** O tempo de cada aviso fica no componente Toast (pausa com hover/foco; erros ficam até fechar). */
    const toast = useCallback((text: string, kind: ToastMsg["kind"] = "info", actions?: ToastAction[]) => {
        const id = Date.now() + Math.random();
        setToasts((t) => [...t, { id, text, kind, actions }]);
    }, []);

    const isDownloaded = useMemo(() => isDownloadedIn(state.history), [state.history]);
    const similarTo = useMemo(() => similarIn(state.history), [state.history]);
    /** Selecionadas que parecem já ter sido baixadas de outro vídeo (mesmo artista + título). */
    const similarSelected = useMemo(
        () => state.videos.filter((v) => state.selected.has(v.id) && similarTo(v)).map((v) => v.id),
        [state.videos, state.selected, similarTo]
    );
    // Só recalcula quando a lista, o filtro ou o histórico mudam (não a cada seleção).
    const visible = useMemo(
        () => filterTracks(state.videos, state.query, state.view, isDownloaded),
        [state.videos, state.query, state.view, isDownloaded]
    );
    const counts = useMemo(() => {
        const downloaded = state.videos.filter((v) => isDownloaded(v)).length;
        return { all: state.videos.length, new: state.videos.length - downloaded, downloaded };
    }, [state.videos, isDownloaded]);
    const visibleSelected = useMemo(
        () => visible.reduce((n, v) => n + (state.selected.has(v.id) ? 1 : 0), 0),
        [visible, state.selected]
    );
    const failedSet = useMemo(() => new Set(failedIds), [failedIds]);
    const historyCount = Object.keys(state.history).length;
    const jobRunning = isJobRunning(job);

    const cancelLookups = useMetadataLookup(state, dispatch);
    /** Selecionadas que ainda esperam a busca detalhada: só elas seguram o download. */
    const waitingCount = useMemo(
        () => state.videos.filter((v) => state.selected.has(v.id) && needsLookup(v)).length,
        [state.videos, state.selected]
    );

    /** Selecionadas sem dados oficiais ("inferido"): dá para buscar de novo pelo menu. */
    const inferredSelected = useMemo(
        () => state.videos.filter((v) => state.selected.has(v.id) && v.metadataSource === "title").length,
        [state.videos, state.selected]
    );

    // --- Título da aba e anúncios para leitor de tela ---
    useEffect(() => {
        if (!job || !jobRunning) {
            document.title = APP_TITLE;
            return;
        }
        const prefix = job.status === "queued" ? "Na fila" : `${job.percent}% · ${jobLabel(job)}`;
        document.title = `${prefix} — ${APP_TITLE}`;
    }, [job, jobRunning]);
    useEffect(() => () => void (document.title = APP_TITLE), []);

    const announced = useRef({ key: "", at: 0 });
    useEffect(() => {
        if (!job) {
            announced.current = { key: "", at: 0 };
            return;
        }
        const label = jobLabel(job);
        const statusKey = `${job.status}|${label}|${job.queuePosition ?? ""}`;
        const prev = announced.current;
        const changed = !prev.key.startsWith(statusKey + "#") && prev.key !== statusKey;
        let text: string | null = null;
        if (changed) {
            text =
                job.status === "queued"
                    ? `Na fila, posição ${job.queuePosition ?? "?"}`
                    : job.status === "downloading"
                      ? `Baixando, faixa ${Math.min(job.index + 1, job.total)} de ${job.total}`
                      : `${label}. ${describeJob(job)}`;
        } else if (job.status === "downloading" && Date.now() - prev.at >= ANNOUNCE_EVERY_MS && !prev.key.endsWith(`#${job.index}`)) {
            text = `Faixa ${Math.min(job.index + 1, job.total)} de ${job.total}`;
        }
        if (text) {
            announced.current = { key: `${statusKey}#${job.index}`, at: Date.now() };
            setAnnouncement(text);
        }
    }, [job]);

    // --- Playlist ---
    // A lista aparece com os dados da busca rápida; useMetadataLookup completa só as faixas selecionadas.
    const loadPlaylist = async (url: string) => {
        if (jobRunning) {
            toast(UI_TEXT.waitCurrentJob, "error");
            return;
        }
        discardZip();
        setJob(null);
        playlistAbort.current?.abort();
        const controller = new AbortController();
        playlistAbort.current = controller;
        setLoading(true);
        try {
            await streamPlaylist(
                url,
                {
                    onList: (videos, _pending, title) => {
                        selectionAnchor.current = null;
                        cancelLookups();
                        dispatch({ type: "loaded", videos });
                        setFailedIds([]);
                        setPlaylistTitle(title);
                        setLoaded(true);
                        setLoading(false);
                    },
                    onTrack: (id, video) => dispatch({ type: "trackResolved", id, video }),
                },
                controller.signal
            );
        } catch (err) {
            toast(uiErrorText(toUiError(err, UI_TEXT.playlistFailed)), "error");
        } finally {
            if (playlistAbort.current === controller) {
                playlistAbort.current = null;
                setLoading(false);
            }
        }
    };

    const cancelPlaylist = () => {
        playlistAbort.current?.abort();
        playlistAbort.current = null;
        setLoading(false);
    };

    // --- Row callbacks (estáveis para o memo de TrackRow) ---
    /** Última faixa clicada — âncora da seleção com Shift. */
    const selectionAnchor = useRef<string | null>(null);
    const onToggle = useCallback((id: string, checked: boolean, range = false) => {
        const anchor = selectionAnchor.current;
        const ids =
            range && anchor && anchor !== id ? rangeBetween(visibleTracks(stateRef.current), anchor, id) : null;
        dispatch(ids ? { type: "setRange", ids, checked } : { type: "toggle", id, checked });
        selectionAnchor.current = id;
    }, []);
    /**
     * Editar artista ou álbum altera todas as faixas da lista com o mesmo valor (vazio não se propaga).
     * Artista renomeado também vale para as próximas playlists. "Desfazer" reverte as faixas e a regra.
     */
    const onEdit = useCallback(
        (id: string, field: EditableField, value: string) => {
            const current = stateRef.current;
            const to = value.trim();
            const targets = BULK_FIELDS.includes(field) ? sameValueIds(current, id, field) : [id];
            const before = current.videos.find((v) => v.id === id)?.[field] ?? "";
            const snapshots = snapshotTracks(current, targets);
            const aliasesBefore = current.aliases;
            dispatch({ type: "editField", id, field, value, applyToSame: true });

            const createsRule = field === "author" && targets.some((t) => canAlias(current.originals[t]?.author, to));
            if (targets.length <= 1 && !createsRule) return;

            const what = field === "author" ? "Artista" : "Álbum";
            const where = targets.length > 1 ? ` em ${plural(targets.length, "faixa", "faixas")}` : "";
            const future = createsRule ? " Vale também para as próximas playlists." : "";
            toast(`${what} “${before}” → “${to}”${where}.${future}`, "info", [
                {
                    label: "Desfazer",
                    onClick: () => dispatch({ type: "restoreTracks", snapshots, aliases: aliasesBefore }),
                },
            ]);
        },
        [toast]
    );
    const onReset = useCallback((id: string) => dispatch({ type: "resetTrack", id }), []);
    const onToggleDownloaded = useCallback((id: string, downloaded: boolean) => {
        dispatch(downloaded ? { type: "markDownloaded", ids: [id] } : { type: "unmarkDownloaded", id });
    }, []);

    // --- Download ---
    const notifyDone = (view: JobView) => {
        if (!notifyRef.current || !notifySupported() || Notification.permission !== "granted") return;
        if (!document.hidden) return;
        try {
            new Notification(jobLabel(view), { body: describeJob(view), tag: "mp3dl-job", icon: "/icon-192.png" });
        } catch {
            // alguns navegadores móveis só aceitam notificações via service worker
        }
    };

    // Aviso do sistema quando o job termina (só se a aba estiver em segundo plano).
    const prevStatus = useRef<JobView["status"] | null>(null);
    useEffect(() => {
        const status = job?.status ?? null;
        const was = prevStatus.current;
        prevStatus.current = status;
        if (job && (status === "completed" || status === "error") && was && was !== status && isJobRunning({ status: was })) {
            notifyDone(job);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [job?.status]);

    const handleEvent = (event: DownloadProgressEvent, videos: JobVideo[]) => {
        setJob((prev) => {
            if (!prev) return prev;
            let next: JobView = {
                ...prev,
                status: event.status,
                percent: computeOverallPercent(event, prev.total),
                index: event.currentIndex ?? prev.index,
                total: event.totalCount || prev.total,
                current: event.currentVideo ? `${event.currentVideo.author} — ${event.currentVideo.title}` : prev.current,
                message: event.message,
                downloadUrl: event.downloadUrl ?? prev.downloadUrl,
                queuePosition: event.status === "queued" ? event.queuePosition : undefined,
                failedIds: event.failedIds ?? prev.failedIds,
            };
            if (event.status === "queued" && event.queuePosition) {
                next = appendLog(next, line(`Na fila · posição ${event.queuePosition}`));
            }
            if (event.message) {
                const kind =
                    event.status === "error" || event.message.startsWith("Falha em")
                        ? "error"
                        : event.status === "completed"
                          ? "success"
                          : undefined;
                next = appendLog(next, line(event.message, kind));
            }
            return next;
        });

        if (event.status === "completed" || event.status === "error") clearJob();
        if (event.status === "completed") {
            // Só as faixas que entraram no ZIP vão para o histórico; as que falharam continuam selecionáveis.
            const failed = new Set(event.failedIds ?? []);
            const ok = videos.filter((v) => !failed.has(v.id));
            dispatch({ type: "markDownloaded", ids: ok.map((v) => v.id), videos: ok });
            setFailedIds([...failed]);
            if (event.downloadUrl) {
                setReadyZip({ url: event.downloadUrl, count: ok.length });
                triggerBrowserDownload(event.downloadUrl);
            }
        }
    };

    /** Assina o progresso. `resumed`: retomando depois de recarregar — se o job sumiu, some em silêncio. */
    const follow = (jobId: string, videos: JobVideo[], resumed = false) => {
        let gotEvent = false;
        unsubscribe.current?.();
        unsubscribe.current = subscribeProgress(jobId, {
            onEvent: (e) => {
                gotEvent = true;
                handleEvent(e, videos);
            },
            onConnectionError: (closed) => {
                if (!closed) return; // o navegador ainda está tentando reconectar
                clearJob();
                if (resumed && !gotEvent) {
                    serverJobId.current = null;
                    setJob(null);
                    toast(UI_TEXT.jobGone);
                    return;
                }
                const message = UI_TEXT.connectionLost;
                setJob((j) => (j && isJobRunning(j) ? appendLog({ ...j, status: "error", message }, line(message, "error")) : j));
            },
        });
    };

    const runJob = async (videos: JobVideo[], zipName: string | undefined) => {
        if (videos.length === 0 || isJobRunning(jobRef.current)) return;
        const generation = ++jobGeneration.current;
        lastRequest.current = { videos, zipName };

        unsubscribe.current?.();
        discardZip(); // um novo download substitui o ZIP anterior
        setJob({
            status: "starting",
            percent: 0,
            index: 0,
            total: videos.length,
            logs: [line(`Iniciando download de ${plural(videos.length, "faixa", "faixas")}`)],
        });

        try {
            const jobId = await startDownload(videos, zipName);
            if (generation !== jobGeneration.current) {
                discardDownload(jobId); // cancelado enquanto o pedido estava em voo
                return;
            }
            serverJobId.current = jobId;
            saveJob({ jobId, videos, zipName, startedAt: Date.now() });
            follow(jobId, videos);
        } catch (err) {
            if (generation !== jobGeneration.current) return;
            const error = toUiError(err, UI_TEXT.downloadFailed);
            const retryAt = error.retryAfter ? Date.now() + error.retryAfter * 1000 : undefined;
            setJob((j) =>
                j ? appendLog({ ...j, status: "error", error, retryAt, message: error.message }, line(uiErrorText(error), "error")) : j
            );
        }
    };

    const toJobVideo = (v: JobVideo): JobVideo => ({
        id: v.id,
        url: v.url,
        title: v.title,
        author: v.author,
        rawAlbum: v.rawAlbum,
        originalId: v.originalId,
    });

    const download = (zipName: string | undefined) => {
        if (waitingCount > 0) return;
        void runJob(selectedVideos(state).map(toJobVideo), zipName);
    };

    const retryLast = () => {
        const req = lastRequest.current;
        if (req) void runJob(req.videos, req.zipName);
    };

    const retryFailed = () => {
        const req = lastRequest.current;
        if (!req || failedIds.length === 0) return;
        const failed = new Set(failedIds);
        // Usa os dados atuais da lista (edições feitas depois) quando a faixa ainda está nela.
        const current = new Map(state.videos.map((v) => [v.id, v]));
        const videos = req.videos.filter((v) => failed.has(v.id)).map((v) => toJobVideo(current.get(v.id) ?? v));
        void runJob(videos, req.zipName);
    };

    const cancelJob = () => {
        jobGeneration.current++;
        unsubscribe.current?.();
        unsubscribe.current = null;
        discardZip();
        clearJob();
        setJob(null);
        toast("Download cancelado.");
    };

    // Recarregou a página com um download em andamento: volta a acompanhar o mesmo job.
    useEffect(() => {
        const saved = loadJob();
        if (!saved) return;
        serverJobId.current = saved.jobId;
        lastRequest.current = { videos: saved.videos, zipName: saved.zipName };
        setJob({
            status: "starting",
            percent: 0,
            index: 0,
            total: saved.videos.length,
            logs: [line("Retomando o download em andamento…")],
        });
        follow(saved.jobId, saved.videos, true);
        return () => {
            unsubscribe.current?.();
            unsubscribe.current = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const redownloadZip = async () => {
        if (!readyZip) return;
        if (await isZipAvailable(readyZip.url)) {
            triggerBrowserDownload(readyZip.url);
        } else {
            setReadyZip(null);
            serverJobId.current = null;
            toast(UI_TEXT.zipExpired, "error");
        }
    };

    const toggleNotify = async () => {
        if (notifyOn) {
            setNotifyOn(false);
            writeFlag(NOTIFY_KEY, false);
            return;
        }
        // Permissão pedida só aqui, no clique do botão.
        let permission = Notification.permission;
        if (permission === "default") permission = await Notification.requestPermission();
        if (permission !== "granted") {
            toast("As notificações estão bloqueadas para este site no navegador.", "error");
            return;
        }
        setNotifyOn(true);
        writeFlag(NOTIFY_KEY, true);
    };

    // --- Menu ---
    const menuItems = [
        { label: "Selecionar apenas novas", onSelect: () => dispatch({ type: "selectNew" }) },
        { label: "Desmarcar todas", onSelect: () => dispatch({ type: "deselectAll" }), disabled: state.selected.size === 0 },
        {
            label: `Desmarcar possivelmente baixadas${similarSelected.length ? ` (${similarSelected.length})` : ""}`,
            disabled: similarSelected.length === 0,
            onSelect: () => dispatch({ type: "setRange", ids: similarSelected, checked: false }),
        },
        {
            label: `Buscar dados de novo${inferredSelected ? ` (${inferredSelected})` : ""}`,
            disabled: inferredSelected === 0,
            onSelect: () => dispatch({ type: "retryLookup" }),
        },
        {
            label: "Marcar selecionadas como baixadas",
            disabled: state.selected.size === 0,
            onSelect: () => {
                const n = state.selected.size;
                dispatch({ type: "markDownloaded", ids: [...state.selected] });
                toast(`${plural(n, "faixa marcada", "faixas marcadas")} como ${pluralWord(n, { one: "baixada", other: "baixadas" })}.`);
            },
        },
        {
            label: "Marcar playlist inteira como baixada",
            onSelect: () => {
                dispatch({ type: "markDownloaded", ids: state.videos.map((v) => v.id) });
                toast("Playlist marcada como baixada.");
            },
        },
    ];

    const ThemeIcon = theme === "light" ? IconSun : theme === "dark" ? IconMoon : IconMonitor;
    const dismissHint = () => {
        setHintSeen(true);
        writeFlag(HINT_KEY, true);
    };

    return (
        <div className={`app ${loaded ? "has-results" : ""}`}>
            <header className="topbar">
                <h1 className="brand">MP3 Downloader</h1>
                <div className="topbar-actions">
                    <button
                        type="button"
                        className="btn btn-ghost btn-theme"
                        onClick={() => setTheme(nextTheme)}
                        aria-label={`Tema: ${THEME_LABEL[theme]}. Mudar para ${THEME_LABEL[nextTheme(theme)]}`}
                        title={`Tema: ${THEME_LABEL[theme]}`}
                    >
                        <ThemeIcon />
                        <span className="btn-theme-label">{THEME_LABEL[theme]}</span>
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => setHistoryOpen(true)} aria-haspopup="dialog">
                        <IconClock />
                        Histórico
                        <span className="muted">{historyCount}</span>
                    </button>
                </div>
            </header>

            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                {announcement}
            </div>

            <main className="content">
                <UrlBar compact={loaded} loading={loading} onSubmit={loadPlaylist} onCancel={cancelPlaylist} onNotice={toast} />

                {loaded && state.videos.length > 0 && (
                    <section className="results" aria-labelledby="results-title">
                        <div className="results-head">
                            <h2 id="results-title">{playlistTitle ?? plural(counts.all, "faixa", "faixas")}</h2>
                            <span className="muted">
                                {playlistTitle && `${plural(counts.all, "faixa", "faixas")} · `}
                                {counts.new} {pluralWord(counts.new, { one: "nova", other: "novas" })} · {counts.downloaded}{" "}
                                {pluralWord(counts.downloaded, { one: "baixada", other: "baixadas" })}
                            </span>
                            {waitingCount > 0 && (
                                <span className="metadata-progress">
                                    <span className="spinner" aria-hidden />
                                    Buscando dados das selecionadas · {state.selected.size - waitingCount} de {state.selected.size}
                                </span>
                            )}
                        </div>

                        {!hintSeen && (
                            <div className="hint" role="note">
                                <p>
                                    {touch ? (
                                        <>
                                            <strong>Dica:</strong> toque numa faixa para marcar ou desmarcar. Use o lápis para editar título,
                                            artista e álbum (as tags do MP3).
                                        </>
                                    ) : (
                                        <>
                                            <strong>Dica:</strong> clique no título, artista ou álbum para editar as tags do MP3.{" "}
                                            <kbd>Shift</kbd> + clique seleciona um intervalo de faixas.
                                        </>
                                    )}
                                </p>
                                <button type="button" className="btn btn-sm" onClick={dismissHint}>
                                    Entendi
                                </button>
                            </div>
                        )}

                        <Toolbar
                            query={state.query}
                            view={state.view}
                            counts={counts}
                            visibleCount={visible.length}
                            visibleSelected={visibleSelected}
                            menuItems={menuItems}
                            onQuery={(query) => dispatch({ type: "setQuery", query })}
                            onView={(view: ViewFilter) => dispatch({ type: "setView", view })}
                            onToggleVisible={(select) =>
                                dispatch({ type: select ? "selectVisible" : "deselectVisible" })
                            }
                        />

                        {visible.length === 0 ? (
                            <p className="empty">Nenhuma faixa corresponde ao filtro.</p>
                        ) : (
                            <ul className="tracks">
                                {visible.map((v) => (
                                    <TrackRow
                                        key={v.id}
                                        video={v}
                                        selected={state.selected.has(v.id)}
                                        downloaded={isDownloaded(v)}
                                        similar={similarTo(v)}
                                        failed={failedSet.has(v.id)}
                                        touch={touch}
                                        onToggle={onToggle}
                                        onEdit={onEdit}
                                        onToggleDownloaded={onToggleDownloaded}
                                        edited={hasSavedEdits(state, v)}
                                        onReset={onReset}
                                    />
                                ))}
                            </ul>
                        )}
                    </section>
                )}
            </main>

            {job ? (
                <ProgressPanel
                    job={job}
                    onClose={() => setJob(null)}
                    onCancel={cancelJob}
                    onRetry={retryLast}
                    onRetryFailed={failedIds.length ? retryFailed : undefined}
                    onRedownload={readyZip ? redownloadZip : undefined}
                    notify={notifySupported() ? { enabled: notifyOn, onToggle: toggleNotify } : undefined}
                />
            ) : (
                <DownloadBar
                    selectedCount={state.selected.size}
                    defaultZipName={playlistTitle}
                    waitingMessage={waitingCount > 0 ? "Aguardando metadados…" : undefined}
                    readyZip={readyZip ?? undefined}
                    onRedownload={redownloadZip}
                    onDownload={download}
                />
            )}

            <HistoryDrawer
                open={historyOpen}
                history={state.history}
                onClose={closeHistory}
                onRemove={(id) => dispatch({ type: "removeFromHistory", id })}
                onClear={() => dispatch({ type: "clearHistory" })}
                aliases={state.aliases}
                onRemoveAlias={(key) => dispatch({ type: "removeAlias", key })}
            />

            <Toasts toasts={toasts} onDismiss={dismissToast} />
        </div>
    );
}
