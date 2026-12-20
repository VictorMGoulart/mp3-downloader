// Aplica o tema escolhido antes da primeira pintura (evita piscar claro/escuro). Arquivo externo para
// funcionar com Content-Security-Policy sem 'unsafe-inline'.
try {
    var t = localStorage.getItem("mp3dl_theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
} catch (e) {}
