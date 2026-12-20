import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { IconMore } from "./Icons";

export type MenuItem = { label: string; onSelect: () => void; disabled?: boolean };

/** Menu de ações (padrão WAI-ARIA "menu button"): setas, Home/End, Esc devolve o foco ao botão. */
export function Menu({ items, label = "Mais ações" }: { items: MenuItem[]; label?: string }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const menuId = useId();

    const enabledItems = () =>
        [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];

    const close = (returnFocus: boolean) => {
        setOpen(false);
        if (returnFocus) trigger.current?.focus();
    };

    useEffect(() => {
        if (!open) return;
        enabledItems()[0]?.focus();
        const onDown = (e: MouseEvent) => {
            if (!ref.current?.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener("mousedown", onDown);
        return () => document.removeEventListener("mousedown", onDown);
    }, [open]);

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        const list = enabledItems();
        const i = list.indexOf(document.activeElement as HTMLButtonElement);
        let next: HTMLButtonElement | undefined;
        if (e.key === "ArrowDown") next = list[(i + 1) % list.length];
        else if (e.key === "ArrowUp") next = list[(i - 1 + list.length) % list.length];
        else if (e.key === "Home") next = list[0];
        else if (e.key === "End") next = list[list.length - 1];
        else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close(true);
            return;
        } else if (e.key === "Tab") {
            setOpen(false);
            return;
        } else return;
        e.preventDefault();
        next?.focus();
    };

    return (
        <div className="menu" ref={ref}>
            <button
                ref={trigger}
                type="button"
                className="btn-icon"
                aria-label={label}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                onClick={() => setOpen((o) => !o)}
                onKeyDown={(e) => {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        setOpen(true);
                    }
                }}
            >
                <IconMore />
            </button>
            {open && (
                <div className="menu-list" role="menu" id={menuId} aria-label={label} ref={listRef} onKeyDown={onKeyDown}>
                    {items.map((item) => (
                        <button
                            key={item.label}
                            type="button"
                            role="menuitem"
                            tabIndex={-1}
                            disabled={item.disabled}
                            onClick={() => {
                                close(true);
                                item.onSelect();
                            }}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
