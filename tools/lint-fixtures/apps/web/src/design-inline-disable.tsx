// An eslint-disable comment must not hide a design violation (decision note N26: noInlineConfig).

// eslint-disable-next-line no-restricted-syntax
// expect: no-restricted-syntax design:color-literal hex-6
export const hidden = "#1d1d1f";

/* eslint-disable no-restricted-syntax */
// expect: no-restricted-syntax design:arbitrary-value width
export const hiddenToo = "w-[13px]";
/* eslint-enable no-restricted-syntax */
