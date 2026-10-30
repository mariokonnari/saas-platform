// The badge (step d3c): a short status. It always carries a text label, because colour never carries meaning
// alone (design principles R6): `children` is a string, and an empty one is refused. The tone only adds to the
// word, it does not replace it.
//
// Neutral and accent are tints (hover-tint and selected-tint) with text that the contrast test classifies;
// danger has no tint in the closed palette, so it is an outline in the danger colour.

export type BadgeTone = "neutral" | "accent" | "danger";

const base = "inline-flex items-center rounded-pill border px-2 py-1 text-caption font-medium";

const tones: Record<BadgeTone, string> = {
  neutral: "border-transparent bg-text/6 text-text",
  accent: "border-transparent bg-accent/10 text-accent",
  danger: "border-danger bg-surface text-danger",
};

export function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: string }) {
  if (children.trim() === "") {
    throw new Error("A Badge needs a text label: colour alone must not carry the meaning (R6).");
  }
  return <span className={`${base} ${tones[tone]}`}>{children}</span>;
}
