import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountExists, passwordChanged, passwordReset, verifyEmail } from "../src/index.js";

// The two emails of stop 5a (ADR 0013). They go through the one escape path, the `html` tag, and neither holds a token of its own making.

const HOSTILE = '<script>alert("x")</script>';

describe("mail: the verify-email template", () => {
  const token = randomBytes(32).toString("base64url");
  const link = `https://app.example.test/verify#token=${token}`;

  it("holds the link in both bodies and a fixed subject", () => {
    const mail = verifyEmail({ name: "Alice", link });
    expect(mail.subject).toBe("Confirm your email address");
    expect(mail.text).toContain(link);
    expect(mail.html).toContain(`href="${link}"`);
    expect(mail.text).toContain("Hello Alice,");
  });

  it("escapes a hostile name in the html and keeps it out of the subject", () => {
    const mail = verifyEmail({ name: HOSTILE, link });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
    expect(mail.subject).not.toContain("script");
  });

  it("a hostile link cannot break out of the attribute", () => {
    const mail = verifyEmail({ name: "A", link: 'https://x.test/"><img src=x>' });
    expect(mail.html).not.toContain("<img");
  });
});

describe("mail: the account-exists template", () => {
  const input = {
    name: "Alice",
    loginLink: "https://app.example.test/login",
    resetLink: "https://app.example.test/forgot-password",
  };

  it("holds the login and reset links and no token", () => {
    const mail = accountExists(input);
    expect(mail.subject).toBe("You already have an account");
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain(input.loginLink);
      expect(body).toContain(input.resetLink);
      expect(body).not.toContain("token");
      expect(body).not.toContain("#");
    }
  });

  it("escapes a hostile name", () => {
    const mail = accountExists({ ...input, name: HOSTILE });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
  });
});

describe("mail: the password-reset template (stop 5b)", () => {
  const token = randomBytes(32).toString("base64url");
  const link = `https://app.example.test/reset#token=${token}`;

  it("holds the link in both bodies, a fixed subject and the 1-hour lifetime", () => {
    const mail = passwordReset({ name: "Alice", link });
    expect(mail.subject).toBe("Reset your password");
    expect(mail.text).toContain(link);
    expect(mail.html).toContain(`href="${link}"`);
    expect(mail.text).toContain("1 hour");
  });

  it("escapes a hostile name and a hostile link", () => {
    const mail = passwordReset({ name: HOSTILE, link: 'https://x.test/"><img src=x>' });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).not.toContain("<img");
    expect(mail.subject).not.toContain("script");
  });
});

describe("mail: the password-changed template (stop 5b, note N226)", () => {
  const input = {
    name: "Alice",
    loginLink: "https://app.example.test/login",
    resetLink: "https://app.example.test/forgot-password",
  };

  it("holds the login and reset links and NO token and no fragment", () => {
    const mail = passwordChanged(input);
    expect(mail.subject).toBe("Your password was changed");
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain(input.loginLink);
      expect(body).toContain(input.resetLink);
      expect(body).not.toContain("token");
      expect(body).not.toContain("#");
    }
    expect((mail.text.match(/https?:\/\//g) ?? []).length).toBe(2);
  });

  it("escapes a hostile name", () => {
    const mail = passwordChanged({ ...input, name: HOSTILE });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
  });
});
