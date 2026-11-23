// The avatar (orgs-and-invites stop 1, the visual identity, proposal B): a person's initials on a disc. No picture
// and no Gravatar: a Gravatar URL is a hash of the address sent to a third party (the plan's D1). The disc is the
// selected tint and the letters the accent, a classified text pair. The avatar always stands next to the person's
// name, so it is hidden from assistive technology and the name is read once.

export type AvatarSize = "small" | "medium";

// Every class is written out in full: Tailwind finds classes by reading the source text.
const sizeClasses: Record<AvatarSize, string> = {
  small: "h-6 w-6 text-caption",
  medium: "h-8 w-8 text-small",
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const firstGrapheme = (word: string): string =>
  graphemes.segment(word)[Symbol.iterator]().next().value!.segment;

/**
 * The first letter of the first word and of the last word, upper-cased: "Ada Lovelace" is "AL", "Μαρία Παπαδοπούλου"
 * is "ΜΠ", "Plato" is "P". A letter is a grapheme, so a letter with an accent or an emoji is never cut in half.
 * `toUpperCase`, not `toLocaleUpperCase`: the result must not depend on the machine's language.
 */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "");
  if (words.length === 0) throw new Error("An Avatar needs a name.");
  const first = firstGrapheme(words[0]!);
  const last = words.length > 1 ? firstGrapheme(words[words.length - 1]!) : "";
  return `${first}${last}`.toUpperCase();
}

export function Avatar({ name, size = "medium" }: { name: string; size?: AvatarSize }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-pill bg-accent/10 font-medium text-accent ${sizeClasses[size]}`}
    >
      {initials(name)}
    </span>
  );
}
