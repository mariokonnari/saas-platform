// Deliberate violations: apps/api importing nodemailer, in every import form. Only packages/core/src/mail may (decision D5, note
// N147): the library's address parsing and its file and URL reading have a long advisory history, so an app uses the Mailer
// interface of @saas/core. Linted as "apps/api/src/nodemailer-violations.ts".

// expect: no-restricted-imports boundary:nodemailer static
import nodemailer from "nodemailer";
// expect: no-restricted-imports boundary:nodemailer type-only
import type { Transporter } from "nodemailer";
// expect: no-restricted-imports boundary:nodemailer inline-type
import { type Transporter as T } from "nodemailer";
// expect: no-restricted-imports boundary:nodemailer reexport
export { createTransport as make } from "nodemailer";
// expect: no-restricted-imports boundary:nodemailer reexport
export * from "nodemailer";
// expect: no-restricted-imports boundary:nodemailer subpath
import { x } from "nodemailer/lib/mailer/index.js";
// expect: no-restricted-imports boundary:nodemailer node-modules
import { y } from "../../node_modules/nodemailer/lib/nodemailer.js";
// expect: no-restricted-syntax boundary:nodemailer dynamic
export const a = await import("nodemailer");
// expect: no-restricted-syntax boundary:nodemailer dynamic-template
export const b = await import(`nodemailer`);
// expect: no-restricted-syntax boundary:nodemailer require
export const c = require("nodemailer");
// expect: no-restricted-imports boundary:nodemailer import-equals
import d = require("nodemailer");
// expect: no-restricted-syntax boundary:nodemailer import-type
export type K = import("nodemailer").Transporter;
