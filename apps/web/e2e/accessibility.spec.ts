import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  axeFindings,
  focusRingFindings,
  overflowFindings,
  undecidedReasons,
} from "./support/checks.js";
import {
  confirmedAccount,
  expect,
  logInThroughScreen,
  test,
  type Stack,
} from "./support/fixtures.js";

// The real-browser accessibility pass (auth stop 8a; ADR 0013 D6; ADR 0009 rule 8; the landing row "The real-browser accessibility
// pass"): every auth screen, in the states a person sees, at 390 px (a phone) and 760 px (a small tablet), checked with axe INCLUDING
// colour contrast, for a horizontal scroll, and for a visible focus ring on every element Tab reaches. Then the controls: the same checks
// on a page broken on purpose must report it, so that the green screens mean something.

const WIDTHS = [390, 760] as const;
const HEIGHT = 844;

/** A token of the right shape that the API does not know: the page shows its form, and nothing is sent until a submit. */
const unknownToken = () => randomBytes(32).toString("base64url");

interface Screen {
  name: string;
  heading: string;
  /** Opens the screen in the state to check. */
  open(page: Page, stack: Stack): Promise<void>;
  signedIn?: boolean;
}

async function submitEmpty(page: Page, button: string) {
  await page.getByRole("button", { name: button }).click();
  await expect(page.getByRole("textbox").first()).toHaveAttribute("aria-invalid", "true");
}

const SCREENS: Screen[] = [
  {
    name: "sign-up",
    heading: "Create your account",
    open: async (page) => void (await page.goto("/sign-up")),
  },
  {
    name: "sign-up with errors",
    heading: "Create your account",
    open: async (page) => {
      await page.goto("/sign-up");
      await submitEmpty(page, "Create account");
    },
  },
  {
    name: "check your email",
    heading: "Check your email",
    open: async (page) => void (await page.goto("/check-email")),
  },
  {
    name: "verify without a token",
    heading: "Open the link from your email",
    open: async (page) => void (await page.goto("/verify")),
  },
  {
    name: "verify with a token",
    heading: "Choose your password",
    open: async (page) => void (await page.goto(`/verify#token=${unknownToken()}`)),
  },
  { name: "login", heading: "Log in", open: async (page) => void (await page.goto("/login")) },
  {
    name: "login with errors",
    heading: "Log in",
    open: async (page) => {
      await page.goto("/login");
      await submitEmpty(page, "Log in");
    },
  },
  {
    name: "forgot password",
    heading: "Reset your password",
    open: async (page) => void (await page.goto("/forgot-password")),
  },
  {
    name: "reset with a token",
    heading: "Choose a new password",
    open: async (page) => void (await page.goto(`/reset#token=${unknownToken()}`)),
  },
  {
    name: "page not found",
    heading: "Page not found",
    open: async (page) => void (await page.goto("/no-such-page")),
  },
  {
    name: "account",
    heading: "Your account",
    signedIn: true,
    open: async (page) => void (await page.goto("/account")),
  },
];

async function signIn(page: Page, stack: Stack) {
  const account = await confirmedAccount(stack, page.context().request);
  await logInThroughScreen(page, account);
}

for (const width of WIDTHS) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: HEIGHT } });

    for (const screen of SCREENS) {
      test(`${screen.name}: axe with colour contrast, no horizontal scroll, a focus ring on every Tab stop`, async ({
        page,
        stack,
      }) => {
        if (screen.signedIn === true) await signIn(page, stack);
        await screen.open(page, stack);
        await expect(page.getByRole("heading", { level: 1, name: screen.heading })).toBeVisible();

        const axe = await axeFindings(page);
        expect(axe.colorContrastRan, "axe ran color-contrast").toBe(true);
        expect(axe.findings).toEqual([]);
        // Every text of an auth screen is decided by axe: none is left undecided.
        expect(axe.undecided).toEqual([]);
        expect(await overflowFindings(page)).toEqual([]);
        const focus = await focusRingFindings(page);
        expect(focus.findings).toEqual([]);
        expect(focus.stops).toBeGreaterThan(0);
      });
    }

    test("account with the log-out-everywhere dialog open: axe, no horizontal scroll, focus starts on Cancel", async ({
      page,
      stack,
    }) => {
      await signIn(page, stack);
      await page.getByRole("button", { name: "Log out everywhere" }).click();
      const dialog = page.getByRole("alertdialog", { name: "Log out on every device?" });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      const axe = await axeFindings(page);
      expect(axe.colorContrastRan).toBe(true);
      expect(axe.findings).toEqual([]);
      // Stated limit: with a modal open, axe cannot decide the dialog's own text, because the dialog lies over the page and the scrim
      // ("bgOverlap", "elmPartiallyObscuring"). Only those two reasons are accepted here; the pairs they would check (muted and text on
      // surface) are held by the contrast test and the rendered-pair check of test/screens/logout-everywhere.test.tsx, not by this run.
      for (const reason of undecidedReasons(axe.undecided)) {
        expect(["bgOverlap", "elmPartiallyObscuring"]).toContain(reason);
      }
      expect(await overflowFindings(page)).toEqual([]);
    });

    test("the dev-only /design page: axe with colour contrast and no horizontal scroll", async ({
      page,
      stack,
    }) => {
      // /design is a dev-only page, not in the production build: the one page served by the suite's dev server (N247 addendum 2).
      await page.goto(`${stack.design}/design`);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const axe = await axeFindings(page);
      expect(axe.colorContrastRan).toBe(true);
      expect(axe.findings).toEqual([]);
      // Stated limits, the only reasons accepted on /design: the select and menu triggers' arrow glyphs are aria-hidden symbols, not text
      // ("nonBmp"), and at 390 px the cells of a table scrolled out of its box are covered by the box's edge ("elmPartiallyObscured").
      for (const reason of undecidedReasons(axe.undecided)) {
        expect(["nonBmp", "elmPartiallyObscured"]).toContain(reason);
      }
      expect(await overflowFindings(page)).toEqual([]);
    });
  });
}

// The controls (ADR 0013 D6: "a low-contrast page and an overflowing page must fail"). Each takes a real screen, breaks one thing in the
// page the browser has, and runs the same function the screens run. If a check could not see the break, the control fails, and so does
// the run.
// A control breaks the page only after the page has rendered, and OUTSIDE the tree React owns (#root): an element put into React's <main>
// while it renders can be dropped by the next commit, and then the check sees nothing for a reason that is not the check. Found in the
// Linux runs of decision B (N247 addendum 2): the overflow control failed twice, with its element absent from the DOM.
async function openRendered(page: Page) {
  await page.goto("/login");
  await expect(page.getByRole("heading", { level: 1, name: "Log in" })).toBeVisible();
}

test.describe("the controls: a broken page must be reported", () => {
  test.use({ viewport: { width: 390, height: HEIGHT } });

  test("low-contrast text is a color-contrast violation", async ({ page }) => {
    await openRendered(page);
    await page.evaluate(() => {
      const text = document.createElement("p");
      text.id = "control-low-contrast";
      text.textContent = "This sentence is too pale to read.";
      text.style.color = "rgb(200, 200, 200)";
      document.body.append(text);
    });
    await expect(page.locator("#control-low-contrast")).toBeAttached();
    const axe = await axeFindings(page);
    expect(axe.findings.join("\n")).toContain("color-contrast");
    expect(axe.findings.join("\n")).toContain("#control-low-contrast");
  });

  test("a fixed-width element wider than 390 px is a horizontal scroll", async ({ page }) => {
    await openRendered(page);
    await page.evaluate(() => {
      const wide = document.createElement("div");
      wide.id = "control-overflow";
      wide.style.width = "600px";
      wide.style.height = "1px";
      document.body.append(wide);
    });
    await expect(page.locator("#control-overflow")).toBeAttached();
    const found = await overflowFindings(page);
    expect(found.join("\n")).toContain("wide in a 390px window");
    expect(found.join("\n")).toContain("div#control-overflow");
  });

  test("a focus ring removed by a style is reported on every Tab stop", async ({ page }) => {
    await openRendered(page);
    await page.addStyleTag({ content: "*:focus-visible { outline: none !important; }" });
    const focus = await focusRingFindings(page);
    expect(focus.stops).toBeGreaterThan(0);
    expect(focus.findings.length).toBeGreaterThanOrEqual(focus.stops);
    expect(focus.findings.join("\n")).toContain("outline none");
  });
});
