export type ThemePref = "system" | "light" | "dark";

export const THEME_KEY = "mp3dl_theme";
export const THEMES: ThemePref[] = ["system", "light", "dark"];
export const THEME_LABEL: Record<ThemePref, string> = { system: "Sistema", light: "Claro", dark: "Escuro" };

export function loadTheme(storage: Storage = localStorage): ThemePref {
    try {
        const v = storage.getItem(THEME_KEY);
        return v === "light" || v === "dark" ? v : "system";
    } catch {
        return "system";
    }
}

export function saveTheme(pref: ThemePref, storage: Storage = localStorage): void {
    try {
        if (pref === "system") storage.removeItem(THEME_KEY);
        else storage.setItem(THEME_KEY, pref);
    } catch {
        // ignora
    }
}

/** Aplica no <html>: data-theme força claro/escuro; sem ele vale o prefers-color-scheme. */
export function applyTheme(pref: ThemePref, root: HTMLElement = document.documentElement): void {
    if (pref === "system") delete root.dataset.theme;
    else root.dataset.theme = pref;
    const dark = pref === "dark" || (pref === "system" && !window.matchMedia?.("(prefers-color-scheme: light)").matches);
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => {
        // Com preferência explícita, as duas tags (claro/escuro) passam a ter a mesma cor.
        if (pref === "system") m.content = m.dataset.default ?? m.content;
        else {
            m.dataset.default ??= m.content;
            m.content = dark ? "#0b0b0c" : "#f7f7f8";
        }
    });
}

export function nextTheme(pref: ThemePref): ThemePref {
    return THEMES[(THEMES.indexOf(pref) + 1) % THEMES.length];
}
