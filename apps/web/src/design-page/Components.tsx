import type { ReactNode } from "react";
import { Badge } from "../components/badge.js";
import { Button, type ButtonVariant } from "../components/button.js";
import { Card } from "../components/card.js";
import { Input } from "../components/input.js";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/table.js";
import { Section } from "./Section.js";

// Every own component in every state (step d3c). Hover, pressed and focus-visible need a pointer or a key, so
// each is shown with the attribute the state variants also match (data-hovered, data-pressed,
// data-focus-visible): the real state and the frozen one run the same CSS. The application never sets them.
// test/components/states.test.tsx proves each of these shows up in the rendered page.

function Sample({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex flex-col items-start gap-2">
      <span className="text-caption text-muted">{label}</span>
      {children}
    </li>
  );
}

function Samples({ children }: { children: ReactNode }) {
  return <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3">{children}</ul>;
}

const BUTTONS: { variant: ButtonVariant; title: string; label: string; reason: string }[] = [
  {
    variant: "primary",
    title: "Primary",
    label: "Save changes",
    reason: "Nothing has changed yet.",
  },
  {
    variant: "secondary",
    title: "Secondary",
    label: "Cancel",
    reason: "There is nothing to cancel.",
  },
  {
    variant: "danger",
    title: "Danger",
    label: "Delete project",
    reason: "Only an owner can delete a project.",
  },
  {
    variant: "ghost",
    title: "Ghost",
    label: "Learn more",
    reason: "The guide is not published yet.",
  },
];

function Buttons() {
  return (
    <div className="flex flex-col gap-6">
      <h3 className="text-heading-sm">Button</h3>
      {BUTTONS.map(({ variant, title, label, reason }) => (
        <div key={variant} className="flex flex-col gap-2">
          <h4 className="text-body font-medium">{title}</h4>
          <Samples>
            <Sample label="Default">
              <Button variant={variant}>{label}</Button>
            </Sample>
            <Sample label="Hover">
              <Button variant={variant} data-hovered="true">
                {label}
              </Button>
            </Sample>
            <Sample label="Pressed">
              <Button variant={variant} data-pressed="true">
                {label}
              </Button>
            </Sample>
            <Sample label="Focus-visible">
              <Button variant={variant} data-focus-visible="true">
                {label}
              </Button>
            </Sample>
            <Sample label="Disabled, with its reason">
              <Button variant={variant} disabled reason={reason}>
                {label}
              </Button>
            </Sample>
            <Sample label="Loading">
              <Button variant={variant} loading>
                {label}
              </Button>
            </Sample>
          </Samples>
        </div>
      ))}
      <div className="flex flex-col gap-2">
        <h4 className="text-body font-medium">With an icon</h4>
        <Samples>
          <Sample label="Leading icon, hidden from screen readers">
            <Button variant="primary" icon="plus">
              Add member
            </Button>
          </Sample>
        </Samples>
      </div>
    </div>
  );
}

function Inputs() {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-heading-sm">Input</h3>
      <Samples>
        <Sample label="Default, with a hint">
          <Input label="Project name" hint="Shown in the sidebar." defaultValue="Apollo" />
        </Sample>
        <Sample label="Focus-visible">
          <Input label="Team name" data-focus-visible="true" />
        </Sample>
        <Sample label="Invalid, with its message">
          <Input
            label="Email"
            defaultValue="name@"
            error="Enter an address like name@example.com."
          />
        </Sample>
        <Sample label="Disabled, with its reason">
          <Input
            label="Billing email"
            defaultValue="billing@example.com"
            disabled
            reason="Only an owner can change it."
          />
        </Sample>
        <Sample label="Required">
          <Input label="Domain" required />
        </Sample>
      </Samples>
    </div>
  );
}

function Cards() {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-heading-sm">Card</h3>
      <Samples>
        <Sample label="With a title">
          <Card title="Plan" level={4}>
            Team, billed monthly.
          </Card>
        </Sample>
        <Sample label="With a footer action">
          <Card
            title="Invite a teammate"
            level={4}
            footer={<Button variant="primary">Send invite</Button>}
          >
            They get an email with a link.
          </Card>
        </Sample>
      </Samples>
    </div>
  );
}

function Badges() {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-heading-sm">Badge</h3>
      <p className="text-small text-muted">A badge always says its status in words.</p>
      <Samples>
        <Sample label="Neutral">
          <Badge>Draft</Badge>
        </Sample>
        <Sample label="Accent">
          <Badge tone="accent">Active</Badge>
        </Sample>
        <Sample label="Danger">
          <Badge tone="danger">Payment failed</Badge>
        </Sample>
      </Samples>
    </div>
  );
}

function Tables() {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-heading-sm">Table</h3>
      <Table caption="Team members and their seats">
        <TableHead>
          <TableRow>
            <TableHeader scope="col">Name</TableHeader>
            <TableHeader scope="col">Role</TableHeader>
            <TableHeader scope="col" align="end">
              Seats
            </TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          <TableRow>
            <TableHeader scope="row">Ada Lovelace</TableHeader>
            <TableCell>Owner</TableCell>
            <TableCell align="end">3</TableCell>
          </TableRow>
          <TableRow>
            <TableHeader scope="row">Grace Hopper</TableHeader>
            <TableCell>Admin</TableCell>
            <TableCell align="end">12</TableCell>
          </TableRow>
          <TableRow>
            <TableHeader scope="row">Alan Turing</TableHeader>
            <TableCell>Member</TableCell>
            <TableCell align="end">1,204</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  );
}

export function Components() {
  return (
    <Section id="components" title="Components">
      <p className="text-body text-muted">
        Our own components, plain elements over the seven tokens. Hover, pressed and focus-visible
        are shown frozen, with the attribute the same styles also match; hover or press the Default
        ones to see the real thing.
      </p>
      <Buttons />
      <Inputs />
      <Cards />
      <Badges />
      <Tables />
    </Section>
  );
}
