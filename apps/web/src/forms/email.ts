// The client's check of an email address (auth stop 7a, moved here in stop 7b when forgot password and resend needed it too). A HINT: it
// catches an empty field and an obvious typo, and the server decides the rest. It never says whether an account exists.

export function emailProblem(value: string): string | undefined {
  if (value.trim() === "") return "Enter your email address.";
  if (!value.includes("@")) return "Enter an email address, such as name@example.com.";
  return undefined;
}
