// The default Tailwind palette, a token in the wrong role, and an opacity nobody classified.

// expect: no-restricted-syntax design:default-palette background
export const background = "bg-red-500";
// expect: no-restricted-syntax design:default-palette text
export const text = "text-slate-700";
// expect: no-restricted-syntax design:default-palette border-side
export const borderSide = "border-t-gray-200";
// expect: no-restricted-syntax design:default-palette variant-prefix
export const variantPrefix = "hover:bg-blue-600";
// expect: no-restricted-syntax design:default-palette white
export const white = "text-white";
// expect: no-restricted-syntax design:default-palette black
export const black = "bg-black";
// expect: no-restricted-syntax design:default-palette ring-offset
export const ringOffset = "ring-offset-white";
// expect: no-restricted-syntax design:default-palette gradient
export const gradient = "from-indigo-500";
// expect: no-restricted-syntax design:default-palette divide
export const divide = "divide-zinc-100";
// expect: no-restricted-syntax design:default-palette among-others
export const amongOthers = "flex p-2 bg-emerald-600 gap-2";
// expect: no-restricted-syntax design:default-palette template
export const template = `p-2 ${"flex"} text-rose-500`;

// expect: no-restricted-syntax design:token-role text-hairline
export const textHairline = "text-hairline";
// expect: no-restricted-syntax design:token-role text-control-border
export const textControlBorder = "text-control-border";
// expect: no-restricted-syntax design:token-role variant-prefix
export const roleVariant = "hover:text-hairline";

// expect: no-restricted-syntax design:opacity unlisted-percent
export const unlistedPercent = "bg-text/40";
// expect: no-restricted-syntax design:opacity muted
export const muted = "text-muted/60";
// expect: no-restricted-syntax design:opacity control-border
export const controlBorder = "border-control-border/50";
// expect: no-restricted-syntax design:opacity accent-not-allowed
export const accentTwenty = "bg-accent/20";
// expect: no-restricted-syntax design:opacity variant-prefix
export const surfaceHover = "hover:bg-surface/80";
// expect: no-restricted-syntax design:opacity wrong-token-for-percent
export const wrongToken = "bg-danger/10";
// expect: no-restricted-syntax design:opacity text-token-wrong-percent
export const textWrongPercent = "bg-text/7";
// expect: no-restricted-syntax design:opacity template
export const template2 = `${"flex"} bg-accent/50`;
// expect: no-restricted-syntax design:opacity prefix-of-allowed-percent
export const prefixOfAllowed = "bg-text/60";
// expect: no-restricted-syntax design:opacity decimal-of-allowed-percent
export const decimalOfAllowed = "bg-text/6.5";
