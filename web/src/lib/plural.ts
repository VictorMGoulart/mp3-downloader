const rules = new Intl.PluralRules("pt-BR");

export type PluralForms = { one: string; other: string };

/**
 * Escolhe a forma pelo número (regras do pt-BR via Intl.PluralRules), sem o número.
 * O CLDR põe o 0 em "one" no português ("0 faixa"); na interface o uso comum é "0 faixas".
 */
export function pluralWord(n: number, forms: PluralForms): string {
    return n !== 0 && rules.select(n) === "one" ? forms.one : forms.other;
}

/** "1 faixa", "2 faixas", "0 faixas". */
export function plural(n: number, one: string, other: string): string {
    return `${n.toLocaleString("pt-BR")} ${pluralWord(n, { one, other })}`;
}
