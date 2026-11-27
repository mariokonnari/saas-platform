import { Avatar } from "../components/avatar.js";
import { BrandMark, Wordmark } from "../components/brand.js";
import { Button } from "../components/button.js";
import { Card } from "../components/card.js";
import { EmptyState } from "../components/empty-state.js";
import { Input } from "../components/input.js";
import { APP_NAME } from "../screens/page.js";
import { Sample, Samples } from "./Sample.js";
import { Section } from "./Section.js";

// The visual identity (previewed in orgs-and-invites stop 1; the app's identity since stop 6a, the ADR 0009 amendment of
// 2026-11-25). Each element on its own: the monogram and the wordmark, initials avatars, the empty state with its icon in
// a soft circle, and the wash behind a sample auth card, in the accent the whole app uses.

export const AVATAR_PEOPLE = [
  "Ada Lovelace",
  "Μαρία Παπαδοπούλου",
  "Plato",
  "Grace Brewster Murray Hopper",
];

const link = "font-medium text-accent underline";

export function Identity() {
  return (
    <Section id="visual-identity" title="Visual identity">
      <p className="text-body text-muted">
        The identity the app uses: the indigo accent, the monogram and wordmark, initials avatars,
        the empty state and the wash behind the auth pages.
      </p>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Monogram and wordmark</h3>
        <Samples>
          <Sample label="Monogram, 24px">
            <BrandMark size="medium" />
          </Sample>
          <Sample label="Monogram, 32px">
            <BrandMark size="large" />
          </Sample>
          <Sample label="Wordmark">
            <Wordmark name={APP_NAME} />
          </Sample>
        </Samples>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Initials avatars</h3>
        <ul className="flex flex-col gap-3">
          {AVATAR_PEOPLE.map((person) => (
            <li key={person} className="flex items-center gap-3 text-body">
              <Avatar name={person} size="small" />
              <Avatar name={person} size="medium" />
              <span>{person}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">Empty state</h3>
        <Card title="Invitations" level={4}>
          <EmptyState
            icon="mail"
            level={4}
            title="No invitations yet"
            description="Invite someone by email. They join when they accept."
            action={
              <Button variant="primary" icon="plus">
                Invite someone
              </Button>
            }
          />
        </Card>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-heading-sm">The wash behind an auth page</h3>
        <div className="flex flex-col items-center gap-6 rounded-card bg-accent/4 px-4 py-12">
          <Wordmark name={APP_NAME} />
          <div className="w-full">
            <Card title="Log in" level={4}>
              <form className="flex flex-col gap-4" onSubmit={(event) => event.preventDefault()}>
                <Input label="Email" type="email" autoComplete="off" />
                <Button variant="primary" type="submit">
                  Log in
                </Button>
                <p className="text-small text-muted">
                  New here?{" "}
                  <a href="#visual-identity" className={link}>
                    Create an account
                  </a>
                </p>
              </form>
            </Card>
          </div>
          <p className="text-small text-muted">A sample: this card sends nothing.</p>
          <a href="#visual-identity" className={`text-small ${link}`}>
            Forgot your password?
          </a>
        </div>
      </div>
    </Section>
  );
}
