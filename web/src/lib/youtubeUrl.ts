const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"]);

/** Mesmos domínios aceitos pelo servidor (src/helper/validation.ts). */
export function isYoutubeUrl(text: string): boolean {
    try {
        const url = new URL(text.trim());
        return (url.protocol === "https:" || url.protocol === "http:") && HOSTS.has(url.hostname.toLowerCase());
    } catch {
        return false;
    }
}

export const EXAMPLE_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
