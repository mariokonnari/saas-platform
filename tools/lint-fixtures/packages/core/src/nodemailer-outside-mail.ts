// Deliberate violations: a file of packages/core OUTSIDE src/mail importing nodemailer. Linted as "packages/core/src/nodemailer-outside-mail.ts".

// expect: no-restricted-imports boundary:nodemailer static
import nodemailer from "nodemailer";
// expect: no-restricted-syntax boundary:nodemailer dynamic
export const a = await import("nodemailer");
// expect: no-restricted-syntax boundary:nodemailer require
export const c = require("nodemailer");
