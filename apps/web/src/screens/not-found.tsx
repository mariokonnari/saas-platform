import { Link } from "../components/link.js";
import { Page } from "./page.js";

export function NotFoundPage() {
  return (
    <Page title="Page not found">
      <p className="text-body">There is no page at this address.</p>
      <p className="text-body">
        <Link to="/">Go to the start page</Link>
      </p>
    </Page>
  );
}
