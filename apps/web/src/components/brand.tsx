// The brand (orgs-and-invites stop 1, the visual identity, proposal B): a monogram and a wordmark. The monogram is the
// letter S, drawn as two arcs (not a font glyph, so it is the same on every device), in the surface colour on an accent
// square: the pair "surface on accent", already classified as text (4.5:1) for the filled button. The wordmark is the
// monogram and the product's name in text. The square uses the accent, so inside the /design preview it is indigo.

export type BrandMarkSize = "medium" | "large";

// Every class is written out in full: Tailwind finds classes by reading the source text.
const sizeClasses: Record<BrandMarkSize, string> = {
  medium: "h-6 w-6 shrink-0",
  large: "h-8 w-8 shrink-0",
};

/** The monogram alone. Decorative: wherever it appears, the product's name is next to it or names the link. */
export function BrandMark({ size = "large" }: { size?: BrandMarkSize }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={sizeClasses[size]}>
      <rect width="24" height="24" rx="6" className="fill-accent" />
      <path
        d="M14.5 8 A2.75 2.75 0 1 0 12 12 A2.75 2.75 0 1 1 9.5 16"
        fill="none"
        strokeWidth="2"
        strokeLinecap="round"
        className="stroke-surface"
      />
    </svg>
  );
}

/** The monogram and the product's name. The name is real text, so it is read and can be selected. */
export function Wordmark({ name }: { name: string }) {
  if (name.trim() === "") throw new Error("A Wordmark needs the product's name.");
  return (
    <span className="inline-flex items-center gap-2">
      <BrandMark />
      <span className="text-body font-medium text-text">{name}</span>
    </span>
  );
}
