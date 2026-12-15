export { escapeHtml, html, SafeHtml } from "./html.js";
export { buildLink, LinkError, type LinkSettings } from "./link.js";
export {
  checkHttpMailKey,
  classifyHttpMailFailure,
  classifyHttpMailResponse,
  createHttpMailer,
  HTTP_MAIL_USER_AGENT,
  type HttpMailKeyAccess,
  type HttpMailerOptions,
} from "./http.js";
export { createMemoryMailer, type MemoryMailer } from "./memory.js";
export {
  assertSendable,
  hasControlCharacter,
  isPlainAddress,
  MailerError,
  messageIdFor,
  type MailMessage,
  type Mailer,
  type MailerErrorFields,
  type MailerErrorKind,
} from "./message.js";
export {
  classifySmtpError,
  createSmtpMailer,
  type SmtpMailerOptions,
  type SmtpSecurity,
} from "./smtp.js";
export {
  accountExists,
  invitationEmail,
  passwordChanged,
  passwordReset,
  testEmail,
  verifyEmail,
  type AccountExistsInput,
  type InvitationEmailInput,
  type PasswordChangedInput,
  type PasswordResetInput,
  type RenderedEmail,
  type TestEmailInput,
  type VerifyEmailInput,
} from "./templates.js";
