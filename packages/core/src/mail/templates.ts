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
