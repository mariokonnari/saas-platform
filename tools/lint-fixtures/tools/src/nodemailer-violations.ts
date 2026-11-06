// Deliberate violations: tools importing nodemailer. Linted as "tools/src/nodemailer-violations.ts".

// expect: no-restricted-imports boundary:nodemailer static
import nodemailer from "nodemailer";
// expect: no-restricted-syntax boundary:nodemailer dynamic
export const a = await import("nodemailer");
// expect: no-restricted-syntax boundary:nodemailer require
export const c = require("nodemailer");
