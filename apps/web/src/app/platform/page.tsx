import { WorkspaceInventory } from "@/components/workspace/inventory";
import { PlatformPage } from "@/components/workspace/platform-page";
import { requireSignIn } from "./sign-in";

// Login is decided per request, so this page is never prerendered at build time.
export const dynamic = "force-dynamic";

/**
 * The platform page's first section: every workspace in the deployment, for
 * its admins (docs/specs/workspaces.md, "Platform admins" and "Workspace
 * inventory"). Anyone else is told the page isn't for them.
 */
export default async function PlatformWorkspacesPage() {
  await requireSignIn("/platform");
  return (
    <PlatformPage section="workspaces">
      <WorkspaceInventory />
    </PlatformPage>
  );
}
