// The icon boundary also holds inside apps/web/src/components/: only icon.tsx, by its exact path, may import
// the icon library. Any other component must ask for an icon by name.

// expect: no-restricted-imports design:icon-import static
import { Check } from "lucide-react";
// expect: no-restricted-imports design:icon-import reexport
export { Plus } from "lucide-react";

export const used = [Check];
