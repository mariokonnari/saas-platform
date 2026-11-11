import { Link as RouterLink } from "react-router";

// A link to another page of the app (auth stop 7a). The router's Link, so following it does not reload the page, with one look:
// accent text (R3: accent is text for links) and an underline, so a link is not told apart by colour alone (R6, WCAG 1.4.1). Closed
// props (R22): a path on this site and a string label. A path must start with one "/": a link to another site is not this component's job,
// and refusing anything else means no screen can build an open redirect out of it.

export type LinkProps = { to: string; children: string };

export function Link({ to, children }: LinkProps) {
  if (!to.startsWith("/") || to.startsWith("//") || to.includes("\\")) {
    throw new Error("A Link goes to a path on this site, starting with one /.");
  }
  if (children.trim() === "") throw new Error("A Link needs a label.");
  return (
    <RouterLink to={to} className="font-medium text-accent underline">
      {children}
    </RouterLink>
  );
}
