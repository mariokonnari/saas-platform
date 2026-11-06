import { describe, expect, it } from "vitest";
import { escapeHtml, html, testEmail } from "../src/index.js";

describe("mail: HTML escaping", () => {
  it("escapes a script tag in a value", () => {
    expect(html`<p>${"<script>alert(1)</script>"}</p>`.toString()).toBe(
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
    );
  });

  it("escapes the quotes that would break out of an attribute", () => {
    const out = html`<a href="${'x" onmouseover="alert(1)'}">go</a>`.toString();
    expect(out).toBe('<a href="x&quot; onmouseover=&quot;alert(1)">go</a>');
    expect(out).not.toContain('" onmouseover=');
    // A single-quoted attribute is broken out of with a single quote: that quote is escaped too.
    expect(escapeHtml("x' onclick='alert(1)")).toBe("x&#39; onclick=&#39;alert(1)");
    expect(html`<b>${"x' onclick='alert(1)"}</b>`.toString()).not.toContain("'");
  });

  it("escapes the ampersand first and the backtick, and turns a number into text", () => {
    expect(escapeHtml("a & b < c > d \" e ' f ` g")).toBe(
      "a &amp; b &lt; c &gt; d &quot; e &#39; f &#96; g",
    );
    expect(escapeHtml("&lt;")).toBe("&amp;lt;");
    expect(html`<b>${42}</b>`.toString()).toBe("<b>42</b>");
  });

  it("keeps the HTML of a nested template, and escapes a plain string that looks like HTML", () => {
    const inner = html`<i>${"<x>"}</i>`;
    expect(html`<p>${inner}</p>`.toString()).toBe("<p><i>&lt;x&gt;</i></p>");
    expect(html`<p>${"<i>not safe</i>"}</p>`.toString()).toBe("<p>&lt;i&gt;not safe&lt;/i&gt;</p>");
  });
});

describe("mail: the test email template", () => {
  const link = (path: string) => `https://app.example.test${path}`;

  it("returns a subject, a text and an html body", () => {
    const mail = testEmail({ name: "Alice", link });
    expect(mail.subject).toBe("Test email");
    expect(mail.text).toContain("Hello Alice,");
    expect(mail.text).toContain("https://app.example.test/");
    expect(mail.html).toContain('<a href="https://app.example.test/">Open the app</a>');
  });

  it("escapes a hostile name in the html and a hostile link in its attribute", () => {
    const mail = testEmail({
      name: '<script>alert("x")</script>',
      link: () => 'https://a.test/" onmouseover="alert(1)',
    });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
    expect(mail.html).not.toContain('" onmouseover="');
    expect(mail.subject).toBe("Test email");
  });
});
