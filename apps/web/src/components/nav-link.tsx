import { NavLink as RouterNavLink } from "react-router";

// A link of the app's navigation (orgs-and-invites stop 6a, the sidebar of the shell). The router's NavLink, so the link to the page that is
// showing gets aria-current="page" from the router, and that same state paints it: the accent on the selected tint (R3: accent is text for
// the selected item; the pair "accent on selected-tint" is classified). The others are text, with the hover tint under a pointer. Unlike
// Link it has no underline: a navigation list is recognised by its place and its name, and the current item is marked by aria-current and
// by weight, not by colour alone (R6). Closed props like Link (R22): a path on this site and a string label.

export type NavLinkProps = {
  to: string;
  children: string;
  /** Match the path exactly (an organization's overview must not stay current on its settings page). */
  end?: boolean;
};

const base =
  "flex items-center rounded-control px-3 py-2 text-body transition-colors duration-base";
// Every class is written out in full: Tailwind finds classes by reading the source text.
const current = `${base} bg-accent/10 font-medium text-accent`;
const other = `${base} text-text hovered:bg-text/6`;

export function NavLink({ to, children, end = false }: NavLinkProps) {
  if (!to.startsWith("/") || to.startsWith("//") || to.includes("\\")) {
    throw new Error("A NavLink goes to a path on this site, starting with one /.");
  }
  if (children.trim() === "") throw new Error("A NavLink needs a label.");
  return (
    <RouterNavLink to={to} end={end} className={({ isActive }) => (isActive ? current : other)}>
      {children}
    </RouterNavLink>
  );
}
