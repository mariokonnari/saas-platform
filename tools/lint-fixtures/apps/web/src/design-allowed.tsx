// What the design rules must allow: every class here is on the token system, and every string is ordinary.
// This file must produce no message at all.

export const tokens = "bg-surface text-text text-muted border border-hairline border-control-border";
export const accents = "text-accent bg-accent text-surface text-danger bg-danger outline-accent";
export const derived = "hover:bg-text/6 active:bg-text/10 bg-accent/10 hover:bg-accent/90 hover:bg-danger/90";
export const states = "data-selected:bg-accent/10 data-focus-visible:outline-accent aria-expanded:bg-text/6";
export const scales = "p-2 px-4 gap-3 rounded-control rounded-card text-body text-small text-caption";
export const headings = "text-heading text-heading-sm text-display font-medium font-normal duration-fast";
export const keywords = "bg-transparent text-current border-current";
export const percent = "w-1/2 opacity-50";

// Ordinary strings that merely resemble a violation.
export const prose = "Pick a colour (optional)";
export const reference = "see [1] for details";
export const indexing = "items[0]";
export const identifier = "rgbValue";
export const issue = "issue #1";
export const emptyBrackets = "[]";
export const element = document.getElementById("root");
export const plain = <div className="mx-auto flex max-w-page flex-col gap-4" id="main" />;
export const template = `p-${2} ${"flex"}`;

// The focus ring is kept: an outline of a given width, offset and colour is fine; only removing it is not.
export const ring = "outline-2 outline-offset-2 outline-offset-0 outline-accent focus-visible:outline-accent";
// A longer word that merely starts or ends with the banned spelling is not the class.
export const longer = "outline-none-ish my-outline-hidden";
