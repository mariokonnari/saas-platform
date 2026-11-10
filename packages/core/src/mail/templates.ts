import { html } from "./html.js";

// Templates are plain functions that return `{ subject, text, html }` (sub-step 6). The HTML goes through `html` only. A
// template never builds a link itself: it is handed `link`, which the caller makes with `buildLink`. The subject is fixed text:
// a value that came from a user does not go into a header, only into a body (the guard refuses a control character anyway).

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface TestEmailInput {
  /** The user's name: free text typed by a person, so it is escaped in the HTML. */
  name: string;
  /** Makes a link to a path of the app (`buildLink` with the configured base). */
  link: (path: string) => string;
}

/** The one template of this step: a message that shows the mail path works. */
export function testEmail({ name, link }: TestEmailInput): RenderedEmail {
  const appLink = link("/");
  return {
    subject: "Test email",
    text: `Hello ${name},\n\nThis is a test email from the platform.\nOpen the app: ${appLink}\n`,
    html: html`<p>Hello ${name},</p>
      <p>This is a test email from the platform.</p>
      <p><a href="${appLink}">Open the app</a></p>`.toString(),
  };
}

export interface VerifyEmailInput {
  name: string;
  /** The verification link, made by the caller with `buildLink`: the token is in its fragment. */
  link: string;
}

/** The link opens a page where the person chooses a password; opening it changes nothing (ADR 0013 D1 rules 1 and 3). */
export function verifyEmail({ name, link }: VerifyEmailInput): RenderedEmail {
  return {
    subject: "Confirm your email address",
    text: `Hello ${name},\n\nConfirm your email address and choose a password: ${link}\n\nThe link works for 24 hours. If this was not you, ignore this email.\n`,
    html: html`<p>Hello ${name},</p>
      <p><a href="${link}">Confirm your email address and choose a password</a></p>
      <p>The link works for 24 hours. If this was not you, ignore this email.</p>`.toString(),
  };
}

export interface AccountExistsInput {
  name: string;
  loginLink: string;
  resetLink: string;
}

/** A sign-up for an address that already has a verified account: two plain links and NO token (ADR 0013). */
export function accountExists({ name, loginLink, resetLink }: AccountExistsInput): RenderedEmail {
  return {
    subject: "You already have an account",
    text: `Hello ${name},\n\nSomeone tried to sign up with this address, and you already have an account.\nLog in: ${loginLink}\nForgot your password? ${resetLink}\n\nIf this was not you, ignore this email.\n`,
    html: html`<p>Hello ${name},</p>
      <p>Someone tried to sign up with this address, and you already have an account.</p>
      <p><a href="${loginLink}">Log in</a></p>
      <p><a href="${resetLink}">Forgot your password?</a></p>
      <p>If this was not you, ignore this email.</p>`.toString(),
  };
}

export interface PasswordResetInput {
  name: string;
  /** The reset link, made by the caller with `buildLink`: the token is in its fragment (`/reset#token=...`, ADR 0013 D1 rule 1). */
  link: string;
}

/** Sent by forgot-password to a VERIFIED account. The link opens a page where the person chooses a new password; opening it changes nothing. */
export function passwordReset({ name, link }: PasswordResetInput): RenderedEmail {
  return {
    subject: "Reset your password",
    text: `Hello ${name},\n\nChoose a new password: ${link}\n\nThe link works for 1 hour. Using it signs you out everywhere. If this was not you, ignore this email: your password has not changed.\n`,
    html: html`<p>Hello ${name},</p>
      <p><a href="${link}">Choose a new password</a></p>
      <p>The link works for 1 hour. Using it signs you out everywhere.</p>
      <p>If this was not you, ignore this email: your password has not changed.</p>`.toString(),
  };
}

export interface PasswordChangedInput {
  name: string;
  loginLink: string;
  resetLink: string;
}

/**
 * After a successful reset or change (the owner's decision, note N226). It tells the person; it changes nothing: NO token, and only two plain
 * links, to log in and to ask for a reset (which itself needs the mailbox).
 */
export function passwordChanged({
  name,
  loginLink,
  resetLink,
}: PasswordChangedInput): RenderedEmail {
  return {
    subject: "Your password was changed",
    text: `Hello ${name},\n\nThe password of your account was just changed, and every other session was signed out.\nIf this was you, there is nothing to do. Log in: ${loginLink}\nIf this was not you, reset your password now: ${resetLink}\n`,
    html: html`<p>Hello ${name},</p>
      <p>The password of your account was just changed, and every other session was signed out.</p>
      <p>If this was you, there is nothing to do. <a href="${loginLink}">Log in</a></p>
      <p>If this was not you, <a href="${resetLink}">reset your password now</a>.</p>`.toString(),
  };
}
