import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  axeFindings,
  focusRingFindings,
  overflowFindings,
  undecidedReasons,
} from "./support/checks.js";
import {
  emailedLink,
  expect,
  gotoSpending,
  logInThroughScreen,
  test,
  type Account,
  type Stack,
} from "./support/fixtures.js";
import { newAddress } from "./support/mail.js";
import {
  createOrganization,
  expectCleanScreen,
  inviteThroughScreen,
  title,
} from "./support/organizations.js";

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

/** Signs in with the test's own account of the seeded pool (the `account` fixture). */
const signIn = (page: Page, account: Account) => logInThroughScreen(page, account);

for (const width of WIDTHS) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: HEIGHT } });

    for (const screen of SCREENS) {
      const check = async (page: Page, stack: Stack) => {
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
      };
      const name = `${screen.name}: axe with colour contrast, no horizontal scroll, a focus ring on every Tab stop`;
      // Only a signed-in screen asks for an account, so a signed-out one claims none of the pool.
      if (screen.signedIn === true) {
        test(name, async ({ page, stack, account }) => {
          await signIn(page, account);
          await check(page, stack);
        });
      } else {
        test(name, async ({ page, stack }) => check(page, stack));
      }
    }

    test("account with the log-out-everywhere dialog open: axe, no horizontal scroll, focus starts on Cancel", async ({
      page,
      account,
    }) => {
      await signIn(page, account);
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

// Orgs-and-invites stop 7: every new screen of the step, in the indigo identity, at 390 and 760 px, with axe INCLUDING colour contrast, the
// horizontal scroll and the focus ring (not inside an open modal, where Tab is trapped in the dialog). One walk per width, as a person
// moves through them, because each screen needs the one before it (an organization, an invitation, its email). The undecided reasons each
// check accepts are the existing specs' stated limits, named at the call (support/organizations.ts).
for (const width of WIDTHS) {
  test.describe(`at ${width} px, the organization screens`, () => {
    test.use({ viewport: { width, height: HEIGHT } });

    test("landing, create, overview, settings, members, invitations, the invite and revoke dialogs, the chooser and the accept page", async ({
      page,
      browser,
      stack,
      account,
    }) => {
      test.setTimeout(180_000);
      const SELECT = ["nonBmp"];
      const MODAL = ["nonBmp", "bgOverlap", "elmPartiallyObscuring"];
      await signIn(page, account);

      await page.goto("/");
      await expect(title(page, "Create an organization")).toBeVisible();
      await expectCleanScreen(page);

      const name = `A11y ${stack.runTag} ${width}`;
      await createOrganization(page, name);
      await expectCleanScreen(page, SELECT);

      const nav = page.getByRole("navigation", { name: "Organization" });
      await nav.getByRole("link", { name: "Settings" }).click();
      await expect(page.getByLabel(/^Organization name/)).toHaveValue(name);
      await expectCleanScreen(page, SELECT);

      await nav.getByRole("link", { name: "Members" }).click();
      await expect(page.getByRole("button", { name: "Leave the organization" })).toBeDisabled();
      await expectCleanScreen(page, SELECT);

      await nav.getByRole("link", { name: "Invitations" }).click();
      await expect(page.getByRole("heading", { name: "No invitations waiting" })).toBeVisible();
      await expectCleanScreen(page, SELECT);

      await page.getByRole("button", { name: "Invite someone" }).click();
      await expect(page.getByRole("dialog", { name: "Invite someone" })).toBeVisible();
      await expectCleanScreen(page, MODAL, { focusRing: false });
      await page.getByRole("button", { name: "Cancel" }).click();

      const invitee = newAddress(stack.runTag);
      await inviteThroughScreen(page, invitee, "Viewer");
      await expectCleanScreen(page, SELECT);
      const { link } = await emailedLink(
        stack,
        invitee,
        "You have been invited to a workspace",
        "/invitations/accept",
      );

      await page.getByRole("button", { name: `Revoke the invitation to ${invitee}` }).click();
      await expect(
        page.getByRole("alertdialog", { name: "Revoke this invitation?" }),
      ).toBeVisible();
      await expectCleanScreen(page, MODAL, { focusRing: false });
      await page.getByRole("button", { name: "Cancel" }).click();

      await createOrganization(page, `${name} second`);
      await page.goto("/organizations");
      await expect(title(page, "Choose an organization")).toBeVisible();
      await expectCleanScreen(page);

      // The accept page for a signed-in account that is not the invited one.
      await gotoSpending(page, link);
      await expect(title(page, `Join ${name}`)).toBeVisible();
      await expectCleanScreen(page);

      // The accept page signed out (register), and a bad link, in a browser of their own.
      const other = await browser.newContext({ viewport: { width, height: HEIGHT } });
      const guest = await other.newPage();
      await gotoSpending(guest, link);
      await expect(title(guest, `Join ${name}`)).toBeVisible();
      await expectCleanScreen(guest);
      await gotoSpending(guest, `/invitations/accept#token=${unknownToken()}`);
      await expect(title(guest, "This invitation cannot be used")).toBeVisible();
      // This page has NO Tab stop by design (stop 6b: every bad link is the one message and nothing else; its alert is not a Tab stop),
      // so the focus-ring walk has nothing to visit and would report "Tab reached no element". Axe and the scroll still run. That it is a
      // dead end with no way onward is a landing row for the polish step (note N388).
      await expectCleanScreen(guest, [], { focusRing: false });
      await expect(guest.locator("a, button, input, select, textarea, [tabindex='0']")).toHaveCount(
        0,
      );
      await other.close();
    });
  });
}

// Projects stop 6: the screens of projects and the audit log (ADR 0015), at 390 and 760 px, with the same checks: axe INCLUDING colour
// contrast, the horizontal scroll, and the focus ring (not inside an open modal). One walk per width, as a person moves through them: the
// empty list, the create dialog, the list, a project's page, the delete dialog, the audit log with a filter applied, and the list with
// the delete toast on screen.
for (const width of WIDTHS) {
  test.describe(`at ${width} px, the project screens and the audit log`, () => {
    test.use({ viewport: { width, height: HEIGHT } });

    test("the empty list, the create dialog, the list, a project's page, the delete dialog, and the audit log filtered", async ({
      page,
      stack,
      account,
    }) => {
      test.setTimeout(180_000);
      const SELECT = ["nonBmp"];
      const MODAL = ["nonBmp", "bgOverlap", "elmPartiallyObscuring"];
      await signIn(page, account);
      const name = `A11y projects ${stack.runTag} ${width}`;
      await createOrganization(page, name);
      await expect(page.getByRole("heading", { name: "No projects yet" })).toBeVisible();
      await expectCleanScreen(page, SELECT);

      await page.getByRole("button", { name: "New project" }).click();
      const dialog = page.getByRole("dialog", { name: "New project" });
      await expect(dialog).toBeVisible();
      await expectCleanScreen(page, MODAL, { focusRing: false });
      // A long name with no space: the list and the heading must wrap it, not scroll sideways.
      const project = `Harbour-${"x".repeat(60)}`;
      await dialog.getByLabel(/^Project name/).fill(project);
      await dialog.getByRole("button", { name: "Create project" }).click();
      await expect(page.getByText(`The project ${project} is created.`)).toBeVisible();
      await expectCleanScreen(page, SELECT);

      await page.getByRole("link", { name: project, exact: true }).click();
      await expect(title(page, project)).toBeVisible();
      await expectCleanScreen(page, SELECT);

      await page.getByRole("button", { name: "Delete this project" }).click();
      await expect(page.getByRole("alertdialog", { name: "Delete this project?" })).toBeVisible();
      await expectCleanScreen(page, MODAL, { focusRing: false });
      await page.getByRole("button", { name: "Cancel" }).click();

      await page
        .getByRole("navigation", { name: "Organization" })
        .getByRole("link", { name: "Audit log" })
        .click();
      await expect(title(page, "Audit log")).toBeVisible();
      const form = page.getByRole("form", { name: "Filters" });
      await form.getByRole("button", { name: /Action$/ }).click();
      await page.getByRole("option", { name: "Project created", exact: true }).click();
      await page.getByRole("button", { name: "Apply filters" }).click();
      await expect(page).toHaveURL(/\/audit\?action=project\.created$/);
      await expect(
        page.getByRole("table", { name: "Audit events, newest first" }).locator("tbody tr"),
      ).toHaveCount(1);
      await expectCleanScreen(page, SELECT);

      // Deleting the long-named project: the list with the toast on screen (a long word wraps inside the toast too).
      await page
        .getByRole("navigation", { name: "Organization" })
        .getByRole("link", { name: "Overview" })
        .click();
      await page.getByRole("link", { name: project, exact: true }).click();
      await expect(title(page, project)).toBeVisible();
      await page.getByRole("button", { name: "Delete this project" }).click();
      await page
        .getByRole("alertdialog", { name: "Delete this project?" })
        .getByRole("button", { name: "Delete project" })
        .click();
      await expect(page.getByText(`The project ${project} is deleted.`)).toBeVisible();
      await expect(page.getByRole("heading", { name: "No projects yet" })).toBeVisible();
      // Stated limit, the one more reason accepted here: the toast floats over the page, so axe cannot decide its text's background
      // ("elmPartiallyObscuring", as for a modal). Its pair (text on surface) is held by the contrast test and the rendered-pair check of
      // the toast's own tests; the wrap is held by test/components/long-words.test.tsx and seen in this run's screenshot.
      await expectCleanScreen(page, [...SELECT, "elmPartiallyObscuring"]);
    });
  });
}

test.describe("the controls, on an organization screen", () => {
  test.use({ viewport: { width: 390, height: HEIGHT } });

  test("low-contrast text on the members screen is a color-contrast violation, and a wide element there is a horizontal scroll", async ({
    page,
    stack,
    account,
  }) => {
    await signIn(page, account);
    await createOrganization(page, `Control ${stack.runTag}`);
    await page
      .getByRole("navigation", { name: "Organization" })
      .getByRole("link", { name: "Members" })
      .click();
    await expect(title(page, "Members")).toBeVisible();
    await page.evaluate(() => {
      const text = document.createElement("p");
      text.id = "control-low-contrast-members";
      text.textContent = "This sentence is too pale to read.";
      text.style.color = "rgb(200, 200, 200)";
      document.body.append(text);
      const wide = document.createElement("div");
      wide.id = "control-overflow-members";
      wide.style.width = "600px";
      wide.style.height = "1px";
      document.body.append(wide);
    });
    const axe = await axeFindings(page);
    expect(axe.findings.join("\n")).toContain("#control-low-contrast-members");
    expect((await overflowFindings(page)).join("\n")).toContain("div#control-overflow-members");
  });
});

// The CI failure of the stop 7 commit (brief note N395): axe measured the invite dialog while its entrance fade was still running (the
// overlay at about half opacity), so every text inside read as low contrast. The checks now wait for the screen to be still. Two tests
// that need no timing luck: the control freezes the fade at the measured moment and must see the failure; the guarantee slows the fade
// twentyfold and must see a clean screen, because the check waits for its end. They use a dialog of the dev-only /design page, which has
// the same overlay and the same fade and needs no account: the suite signs up exactly ten accounts a run, the per-address limit (N395).
test.describe("the stillness wait before axe", () => {
  test.use({ viewport: { width: 390, height: HEIGHT } });

  /**
   * Opens the dialog with the fade lasting `duration` ms: `--duration-base`, which the fade reads, is set BEFORE the click, so the fade is
   * certainly running afterwards whatever the machine's speed (a throttled CPU had finished a 150 ms fade before a test could catch it).
   */
  async function openDialog(page: Page, stack: Stack, duration: number) {
    await page.goto(`${stack.design}/design`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.evaluate(
      (ms) => document.documentElement.style.setProperty("--duration-base", `${ms}ms`),
      duration,
    );
    await page.getByRole("button", { name: "Rename project" }).click();
    await expect(page.getByRole("dialog", { name: "Rename project?" })).toBeAttached();
  }

  /** The running `fade-in` animations, as their state. */
  const fades = (page: Page) =>
    page.evaluate(() =>
      document
        .getAnimations()
        .filter((animation) => (animation as CSSAnimation).animationName === "fade-in")
        .map((animation) => animation.playState),
    );

  test("control: the fade frozen at the measured point (22% in, as 33 ms of 150), axe WITHOUT the wait reports colour contrast on the dialog (the CI failure, reproduced)", async ({
    page,
    stack,
  }) => {
    const duration = 100_000;
    await openDialog(page, stack, duration);
    const opacity = await page.evaluate((total) => {
      // The overlay's fade, the one whose element holds the dialog: /design has other fades (a card's), and freezing one of those
      // leaves the overlay near 0 opacity, which axe skips as hidden.
      const dialog = document.querySelector('[role="dialog"]');
      const fade = document.getAnimations().find((animation) => {
        const target = (animation.effect as KeyframeEffect).target;
        return (
          (animation as CSSAnimation).animationName === "fade-in" &&
          target instanceof Element &&
          dialog !== null &&
          target.contains(dialog)
        );
      });
      if (fade === undefined) return null;
      fade.pause();
      fade.currentTime = 0.22 * total;
      const overlay = (fade.effect as KeyframeEffect).target as Element;
      return Number(getComputedStyle(overlay).opacity);
    }, duration);
    // The dialog is half transparent, as on CI: the moment is real, not assumed.
    expect(opacity).not.toBeNull();
    expect(opacity!).toBeGreaterThan(0.3);
    expect(opacity!).toBeLessThan(0.8);
    const axe = await axeFindings(page, { still: false });
    expect(axe.findings.join("\n")).toContain("color-contrast");
  });

  test("the guarantee: with a 3-second fade running when the check starts, the check waits for its end and the dialog is clean", async ({
    page,
    stack,
  }) => {
    await openDialog(page, stack, 3_000);
    expect(await fades(page)).toContain("running");
    const axe = await axeFindings(page);
    expect(axe.findings).toEqual([]);
    expect(await fades(page)).not.toContain("running");
  });
});
