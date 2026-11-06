// The one place HTML is escaped. A template never builds HTML by hand: it writes it with the `html` tagged template, which
// escapes every interpolated value. No templating engine (decision of sub-step 6).

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/** Text that is already HTML and must not be escaped again. Only `html` makes one, so a plain string cannot pass as one. */
export class SafeHtml {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  toString(): string {
    return this.#value;
  }
}

/** Escapes the five characters that matter in text and in a quoted attribute, and the backtick. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (char) => ESCAPES[char] ?? char);
}

/**
 * html`<p>Hello ${name}</p>`: the fixed parts are the template's own HTML, every `${value}` is escaped, and a value made by
 * another `html` call is kept as it is (so templates can nest). Everything else, a number included, goes through `String`.
 */
export function html(strings: TemplateStringsArray, ...values: readonly unknown[]): SafeHtml {
  let out = strings[0] ?? "";
  values.forEach((value, index) => {
    out += value instanceof SafeHtml ? value.toString() : escapeHtml(String(value));
    out += strings[index + 1] ?? "";
  });
  return new SafeHtml(out);
}
