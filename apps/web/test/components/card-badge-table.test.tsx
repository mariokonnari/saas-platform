// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Badge } from "../../src/components/badge.js";
import { Button } from "../../src/components/button.js";
import { Card } from "../../src/components/card.js";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../../src/components/table.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";

// Card, Badge and Table (step d3c): semantics a screen reader relies on, and the rules that make them
// refuse to render wrongly.

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("Card", () => {
  it("is a group named by its title, and the title is a real heading at the level chosen", () => {
    setup(
      <Card title="Plan" level={3}>
        Team, billed monthly.
      </Card>,
    );
    const group = screen.getByRole("group", { name: "Plan" });
    expect(within(group).getByRole("heading", { level: 3, name: "Plan" })).toBeTruthy();
    expect(within(group).getByText("Team, billed monthly.")).toBeTruthy();
  });

  it("the heading is level 2 unless asked", () => {
    setup(<Card title="Plan">Body</Card>);
    expect(screen.getByRole("heading", { level: 2, name: "Plan" })).toBeTruthy();
  });

  it("has a hairline edge and no shadow, and a footer action is reachable", async () => {
    const { user } = setup(
      <Card title="Invite" footer={<Button variant="primary">Send invite</Button>}>
        Body
      </Card>,
    );
    const group = screen.getByRole("group", { name: "Invite" });
    expect(group.className).toContain("border-hairline");
    expect(group.className).not.toMatch(/shadow/);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Send invite" }));
  });

  it("control: a card with no title is refused", () => {
    quiet();
    expect(() => setup(<Card title=" ">Body</Card>)).toThrow("needs a title");
    vi.restoreAllMocks();
  });
});

describe("Badge", () => {
  it("always shows its status in words, in every tone", () => {
    setup(
      <>
        <Badge>Draft</Badge>
        <Badge tone="accent">Active</Badge>
        <Badge tone="danger">Payment failed</Badge>
      </>,
    );
    for (const word of ["Draft", "Active", "Payment failed"]) {
      expect(screen.getByText(word).textContent).toBe(word);
    }
  });

  it("is not interactive: it is not focusable and has no role of its own", async () => {
    const { user } = setup(<Badge>Draft</Badge>);
    await user.tab();
    expect(document.activeElement).toBe(document.body);
    expect(screen.getByText("Draft").getAttribute("role")).toBeNull();
  });

  it("control: a badge with no text is refused, and so is a non-string label (compile error)", () => {
    quiet();
    expect(() => setup(<Badge>{""}</Badge>)).toThrow("needs a text label");
    // @ts-expect-error The label is a string: an icon or a colour alone cannot be the label.
    const element = <Badge>{1}</Badge>;
    expect(element).toBeTruthy();
    vi.restoreAllMocks();
  });
});

function Sample() {
  return (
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
      </TableBody>
    </Table>
  );
}

describe("Table", () => {
  it("is a real table, named by its caption, with scoped column and row headers", () => {
    setup(<Sample />);
    const table = screen.getByRole("table", { name: "Team members and their seats" });
    const columns = within(table).getAllByRole("columnheader");
    const rows = within(table).getAllByRole("rowheader");
    expect(columns.map((cell) => [cell.textContent, cell.getAttribute("scope")])).toEqual([
      ["Name", "col"],
      ["Role", "col"],
      ["Seats", "col"],
    ]);
    expect(rows.map((cell) => [cell.textContent, cell.getAttribute("scope")])).toEqual([
      ["Ada Lovelace", "row"],
      ["Grace Hopper", "row"],
    ]);
    expect(within(table).getAllByRole("cell")).toHaveLength(4);
    expect(within(table).getAllByRole("row")).toHaveLength(3);
  });

  it("numbers are aligned to the end with tabular figures, text to the start", () => {
    setup(<Sample />);
    expect(screen.getByRole("columnheader", { name: "Seats" }).className).toMatch(
      /text-right.*tabular-nums/,
    );
    expect(screen.getByRole("cell", { name: "12" }).className).toMatch(/text-right.*tabular-nums/);
    expect(screen.getByRole("cell", { name: "Owner" }).className).toContain("text-left");
  });

  it("rules are hairline, and rows have no hover tint because they are not interactive", () => {
    setup(<Sample />);
    for (const row of screen.getAllByRole("row")) {
      expect(row.className).not.toMatch(/hover|hovered/);
    }
    for (const cell of [...screen.getAllByRole("cell"), ...screen.getAllByRole("columnheader")]) {
      expect(cell.className).toContain("border-hairline");
    }
  });

  it("its scroll box is a named group that a keyboard can focus", async () => {
    const { user } = setup(<Sample />);
    const box = screen.getByRole("group", { name: "Team members and their seats" });
    await user.tab();
    expect(document.activeElement).toBe(box);
  });

  it("control: a table with no caption is refused, and a header cell with no scope is a compile error", () => {
    quiet();
    expect(() =>
      setup(
        <Table caption=" ">
          <TableBody>
            <TableRow>
              <TableCell>x</TableCell>
            </TableRow>
          </TableBody>
        </Table>,
      ),
    ).toThrow("needs a caption");
    // @ts-expect-error `scope` is required: a header must say what it is a header of.
    const header = <TableHeader>Name</TableHeader>;
    expect(header).toBeTruthy();
    vi.restoreAllMocks();
  });
});

describe("axe", () => {
  it("finds nothing in a card, the badges and a table", async () => {
    setup(
      <>
        <Card title="Plan" footer={<Button>Change plan</Button>}>
          Team.
        </Card>
        <Badge>Draft</Badge>
        <Badge tone="accent">Active</Badge>
        <Badge tone="danger">Payment failed</Badge>
        <Sample />
      </>,
    );
    expect(await axeViolations()).toEqual([]);
  });
});
