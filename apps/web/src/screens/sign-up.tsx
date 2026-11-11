import { USER_NAME_MAX_LENGTH } from "@saas/shared";
import { useState } from "react";
import { useNavigate } from "react-router";
import { messageFor } from "../api/errors.js";
import { Alert } from "../components/alert.js";
import { Button } from "../components/button.js";
import { Input } from "../components/input.js";
import { Link } from "../components/link.js";
import { useSubmission } from "../forms/use-submission.js";
import { useSession } from "../session/session.js";
import { Page } from "./page.js";

// Sign-up (auth stop 7a; ADR 0013 D1 B). A name and an email and nothing else: the password is chosen at the link. The API answers the
// same 202 for a new address, an unverified one and an existing account (ADR 0002, no enumeration), so this page goes to the same "check
// your email" screen in every case and cannot tell them apart either. The address is NOT carried to the next screen (not in the URL, not in
// the history state, which the browser keeps on disk): that screen says "the address you entered".

interface Problems {
  name?: string;
  email?: string;
  form?: string;
}

function check(name: string, email: string): Problems {
  const problems: Problems = {};
  if (name.trim() === "") problems.name = "Enter your name.";
  else if (name.trim().length > USER_NAME_MAX_LENGTH)
    problems.name = `Use at most ${USER_NAME_MAX_LENGTH} characters.`;
  if (email.trim() === "") problems.email = "Enter your email address.";
  else if (!email.includes("@"))
    problems.email = "Enter an email address, such as name@example.com.";
  return problems;
}

export function SignUpPage() {
  const { client } = useSession();
  const navigate = useNavigate();
  const submission = useSubmission();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [problems, setProblems] = useState<Problems>({});

  const onSubmit = submission.handle(async () => {
    const found = check(name, email);
    setProblems(found);
    if (Object.keys(found).length > 0) return false;
    try {
      await client.signUp({ name: name.trim(), email: email.trim() });
    } catch (error) {
      setProblems({ form: messageFor(error) });
      return false;
    }
    void navigate("/check-email");
    return true;
  });

  return (
    <Page title="Create your account">
      <p className="text-body text-muted">
        Enter your name and email. We will send you a link to choose your password.
      </p>
      {problems.form === undefined ? null : (
        <Alert ref={submission.alertRef} tone="error" title="Sign-up did not go through">
          {problems.form}
        </Alert>
      )}
      <form ref={submission.formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Input
          label="Name"
          name="name"
          autoComplete="name"
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          {...(problems.name === undefined ? {} : { error: problems.name })}
        />
        <Input
          label="Email"
          name="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          {...(problems.email === undefined ? {} : { error: problems.email })}
        />
        <div>
          <Button type="submit" variant="primary" loading={submission.pending}>
            Create account
          </Button>
        </div>
      </form>
      <p className="text-body">
        Already have an account? <Link to="/login">Log in</Link>
      </p>
    </Page>
  );
}
