// Control: packages/core/src/mail is the one place that may import nodemailer. No expectations.
import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
export const a = await import("nodemailer");
export type Types = [typeof nodemailer, Transporter];
